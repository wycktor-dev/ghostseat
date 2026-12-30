// SPDX-License-Identifier: AGPL-3.0-only

// Package send sends a stream to many people, straight from the computer of whoever streams to each of theirs. The
// video is encoded once per version in use (the main one and, if someone needs it, a light one): here it is
// copied.
package send

import (
	"cmp"
	"context"
	"log/slog"
	"maps"
	"os"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/wycktor-dev/ghostseat/engine/internal/media"
)

// Config is what sending needs to know.
type Config struct {
	ICEServers []webrtc.ICEServer
	// OnEvent gets what whoever controls the engine has to pass on or show.
	OnEvent func(Event)
	Log     *slog.Logger
	// Setting adjusts the network in tests.
	Setting func(*webrtc.SettingEngine)
	// GiveUp is how long to wait for a connection before giving up on it.
	GiveUp time.Duration
	// UploadKbps is the upload limit chosen by the person, everyone added up. Zero: no limit.
	UploadKbps int
	// Adapt gives whoever's connection falls behind a version with less weight, by itself. Off, which is how the app uses it,
	// everyone gets the quality they picked with the weight of the stream, and is only told that it does not fit.
	Adapt bool
	// Levels are the steps of the automatic bitrate, from the lowest to the highest. Empty: the one of the stream, fixed.
	Levels []int
}

// Event is a notice about a person who is watching.
type Event struct {
	Kind string
	Peer string
	Call string
	// The SDP of the answer.
	SDP       string
	Candidate *webrtc.ICECandidateInit
	// State: "connected", "lost" (may come back by itself), "failed" or "closed".
	State string
	// After is the time between the request and the connection.
	After time.Duration
	Path  *Path
}

// Kinds of Event.
const (
	KindAnswer    = "answer"
	KindCandidate = "candidate"
	KindState     = "state"
)

// keyframeGap is the shortest time between two forced full frames: many people joining at once cost
// only one.
const keyframeGap = 250 * time.Millisecond

// silenceAfter is how long the sound may be missing before silence takes its place.
const silenceAfter = 60 * time.Millisecond

// opusSilence is an Opus packet with 20 ms of silence.
var opusSilence = []byte{0xf8, 0xff, 0xfe}

// Preview is whoever streams seeing their own screen. It gets the same video, inside the computer: it does not count
// as a viewer or decide the weight of the video.
const Preview = "me"

var allTiers = func() (out [media.Tiers]media.Tier) {
	for i := range out {
		out[i] = media.Tier(i)
	}
	return out
}()

// maxPicks is how many extra versions are made at once, besides the normal and the light ones. Each one is another
// encoding on the computer of whoever streams. Without a graphics card there are none.
const maxPicks = 2

// Hub distributes a stream.
type Hub struct {
	cfg       Config
	stream    media.Stream
	keyframes [len(allTiers)]*media.Keyframes

	mu      sync.Mutex
	peers   map[string]*Peer
	closed  bool
	upload  int
	ladder  *ladder
	levels  []int
	kbps    [len(allTiers)]int
	active  [len(allTiers)]bool
	trims   [len(allTiers)]trim
	asked   [len(allTiers)]int
	frames  int
	counted time.Time
	// pace follows the main version, and changed says it went on or off since the last count.
	pace    pauses
	changed bool

	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// NewHub starts distributing stream. The caller still owns it, and stops it after Close.
func NewHub(cfg Config, stream media.Stream) *Hub {
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	if cfg.OnEvent == nil {
		cfg.OnEvent = func(Event) {}
	}
	if cfg.GiveUp == 0 {
		cfg.GiveUp = 30 * time.Second
	}
	ctx, cancel := context.WithCancel(context.Background())
	h := &Hub{cfg: cfg, stream: stream, peers: map[string]*Peer{}, upload: cfg.UploadKbps, cancel: cancel}
	h.ladder = h.climb(cfg.Levels)
	h.active[media.Main] = true
	for _, t := range allTiers {
		h.kbps[t] = stream.Layer(t).Kbps
		h.asked[t] = h.kbps[t] // What the encoder starts with.
		h.keyframes[t] = media.NewKeyframes(keyframeGap, func() {
			if err := stream.RequestKeyframe(t); err != nil {
				cfg.Log.Warn("ask for a full frame", "err", err)
			}
		})
	}
	h.wg.Add(2)
	go h.pumpVideo(ctx)
	go h.controlRate(ctx)
	if stream.Audio() != nil {
		h.wg.Add(1)
		go h.pumpAudio(ctx)
	}
	return h
}

func (h *Hub) pumpVideo(ctx context.Context) {
	defer h.wg.Done()
	for {
		select {
		case f, ok := <-h.stream.Video():
			if !ok {
				return
			}
			h.mu.Lock()
			var stopped time.Duration
			if f.Tier == media.Main {
				h.frames++
				if h.active[media.Main] {
					stopped = h.pace.add(time.Now())
				}
			}
			h.trims[f.Tier].add(len(f.Data))
			h.mu.Unlock()
			if stopped > 0 {
				h.cfg.Log.Info("stutter: no picture came from the encoder", "ms", stopped.Milliseconds())
			}
			for _, p := range h.list() {
				p.pushVideo(f)
			}
		case <-ctx.Done():
			return
		}
	}
}

// pumpAudio sends the sound, and silence while there is none: that way the connection never has to change when a
// program starts or stops playing.
func (h *Hub) pumpAudio(ctx context.Context) {
	defer h.wg.Done()
	in := h.stream.Audio()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	last := time.Now().Add(-silenceAfter)
	var clock audioClock
	push := func(f media.EncodedFrame, now time.Time) {
		at, ok := clock.stamp(now, f.PTS)
		if !ok {
			return
		}
		f.PTS = at
		for _, p := range h.list() {
			p.pushAudio(f)
		}
	}
	for {
		select {
		case f, ok := <-in:
			if !ok {
				in = nil
				continue
			}
			last = time.Now()
			push(f, last)
		case now := <-tick.C:
			if now.Sub(last) >= silenceAfter {
				push(media.EncodedFrame{Data: opusSilence, Duration: 20 * time.Millisecond}, now)
			}
		case <-ctx.Done():
			return
		}
	}
}

// controlRate decides, ten times per second, who gets which version and how much each one weighs.
func (h *Hub) controlRate(ctx context.Context) {
	defer h.wg.Done()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case now := <-tick.C:
			h.balance(now)
		case <-ctx.Done():
			return
		}
	}
}

func (h *Hub) balance(now time.Time) {
	full := [len(allTiers)]media.Layer{}
	for _, t := range allTiers {
		full[t] = h.stream.Layer(t)
	}
	if full[media.Main].Kbps == 0 {
		return // Changing quality.
	}
	want := [len(allTiers)]int{}
	for t, l := range full {
		want[t] = l.Kbps
	}
	used := [len(allTiers)]bool{}
	people := [len(allTiers)]int{}
	peers := h.list()
	picks, denied := h.choosePicks(peers, full)
	for _, p := range peers {
		p.answerPick(denied)
	}
	h.mu.Lock()
	limit, ceiling := h.upload, h.ladder.ceiling()
	h.mu.Unlock()
	takes := make([]int, len(peers))
	watching, top, thin, anyone := 0, 0, 0, false
	for i, p := range peers {
		kbps, on := p.measure(now, ceiling)
		if takes[i] = kbps; !on {
			takes[i] = -1
		} else if kbps > 0 && p.id != Preview && p.wantsMain(picks) {
			watching++
			top = max(top, kbps)
			takes, tier := p.takes()
			if tier == media.Thin || tier == media.Slim {
				thin = max(thin, takes)
			}
			anyone = anyone || tier == media.Main
		}
	}
	if watching > 0 {
		h.mu.Lock()
		h.ladder.step(now, top, anyone, limit/watching)
		h.mu.Unlock()
	}
	// The full weight is the one that was chosen, whoever watches. Only the upload limit of the person goes below it.
	if limit > 0 && watching > 0 {
		ceiling = min(ceiling, max(limit/watching, full[media.Main].MinKbps))
	}
	for _, t := range []media.Tier{media.Main, media.Thin, media.Slim} {
		full[t].Kbps = min(full[t].Kbps, ceiling)
		want[t] = full[t].Kbps
	}
	card := h.stream.Info().Hardware
	var own *Peer
	for i, p := range peers {
		if takes[i] < 0 {
			continue
		}
		if p.id == Preview {
			own = p
			continue
		}
		tier := p.choose(now, full, picks, room{full: ceiling, thin: thin, card: card})
		used[tier] = true
		used[p.current()] = true // Until the change is done.
		people[tier]++
		if kbps := takes[i]; kbps > 0 && (tier == media.Low || h.cfg.Adapt && (tier != media.Main || !card)) {
			// Among those who share a lighter version, the one with the least room decides. Without a card there are no versions
			// apart, and the main one has to give way.
			want[tier] = min(want[tier], max(kbps, full[tier].MinKbps))
		}
	}
	if own != nil {
		tier := previewTier(full, people, card)
		own.show(tier)
		used[tier] = true
		used[own.current()] = true
	}
	light, rest := people[media.Low]*want[media.Low], 0
	for t := range want {
		if media.Tier(t) != media.Low {
			rest += people[t] * want[t]
		}
	}
	if limit > 0 && light+rest > limit && rest > 0 {
		// The upload limit is the person's: it shrinks the light one last.
		for t := range want {
			if media.Tier(t) != media.Low && people[t] > 0 {
				want[t] = max(full[t].MinKbps/2, want[t]*max(limit-light, 0)/rest)
			}
		}
	}
	// With nobody, the main one stays ready: whoever joins sees the picture at once.
	if !slices.Contains(used[:], true) {
		used[media.Main] = true
	}
	for _, t := range allTiers {
		h.mu.Lock()
		turned := h.active[t] != used[t]
		if turned && t == media.Main {
			// Nobody was getting it while it was off: that is not a freeze, nor few frames per second.
			h.pace, h.changed = pauses{told: h.pace.told}, true
		}
		h.active[t] = used[t]
		ask := 0
		if want[t] > 0 {
			h.kbps[t] = want[t]
			ask = h.trims[t].step(now, want[t])
		}
		changed := ask > 0 && ask != h.asked[t]
		if changed {
			h.asked[t] = ask
		}
		h.mu.Unlock()
		if turned {
			h.cfg.Log.Info("version of the video", "which", t, "on", used[t])
			h.stream.SetActive(t, used[t])
			if used[t] {
				h.keyframes[t].Request()
			}
		}
		if changed {
			h.cfg.Log.Debug("weight of the video", "version", t, "kbps", want[t], "asked", ask)
			if err := h.stream.SetBitrate(t, ask); err != nil {
				h.cfg.Log.Warn("change the weight of the video", "err", err)
			}
		}
	}
}

// previewName is the quality whoever streams sees their own screen in. Decoding the full one next to the game cost more than
// making this one apart: 4.2% of the CPU against 2.4%, and 1.5% without a preview (docs/performance.md).
const previewName = "720p30"

// previewTier is the version for the preview: small, or the main one when that is already small or there is no card to
// make one more.
func previewTier(full [len(allTiers)]media.Layer, people [len(allTiers)]int, card bool) media.Tier {
	small, ok := media.PickTier(previewName)
	if !ok || !card || full[small].Kbps == 0 {
		return media.Main
	}
	if other, ok := media.PickTier("720p60"); ok && people[other] > 0 && people[small] == 0 {
		return other // Someone already gets this one.
	}
	return small
}

// choosePicks says which version serves each quality viewers asked for by name. The ones already being made come
// first, so a new request never takes the quality of someone who is watching; then the ones most people want. What
// does not fit gets the closest that is already being made: never larger than asked, except for the normal one.
func (h *Hub) choosePicks(peers []*Peer, full [len(allTiers)]media.Layer) (out map[string]media.Tier, denied map[string]bool) {
	asked := map[string]int{}
	for _, p := range peers {
		if name := p.wants(); name != "" {
			asked[name]++
		}
	}
	h.mu.Lock()
	active := h.active
	h.mu.Unlock()
	idle := func(name string) int {
		if t, ok := media.PickTier(name); ok && active[t] {
			return 0
		}
		return 1
	}
	names := slices.SortedFunc(maps.Keys(asked), func(a, b string) int {
		return cmp.Or(cmp.Compare(idle(a), idle(b)), cmp.Compare(asked[b], asked[a]), cmp.Compare(a, b))
	})
	out, denied = map[string]media.Tier{}, map[string]bool{}
	extra := 0
	room := maxPicks
	if !h.stream.Info().Hardware {
		room = 0
	}
	for _, name := range names {
		q := media.Qualities[name]
		main, low := full[media.Main], full[media.Low]
		t, _ := media.PickTier(name)
		switch {
		case q.Height >= main.Height && q.FPS >= main.FPS:
			out[name] = media.Main
		case full[t].Kbps > 0 && extra < room:
			out[name] = t
			extra++
		case q.Height <= 480 || low.Height >= q.Height:
			out[name] = media.Low
			denied[name] = q.Height != low.Height && full[t].Kbps > 0
		default:
			out[name] = media.Main
			denied[name] = true
		}
	}
	return out, denied
}

// climb makes the ladder of a stream, which never goes above its bitrate.
func (h *Hub) climb(levels []int) *ladder {
	top := h.stream.Info().Kbps
	var steps []int
	for _, l := range levels {
		if l = min(l, top); len(steps) == 0 || l > steps[len(steps)-1] {
			steps = append(steps, l)
		}
	}
	if len(steps) == 0 {
		steps = []int{top}
	}
	h.levels = levels
	return newLadder(steps)
}

func (h *Hub) ceiling() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.ladder.ceiling()
}

// Reset starts the sums over after a change of quality. levels are the ones of the new quality, or nil if they stay.
func (h *Hub) Reset(levels []int) {
	h.mu.Lock()
	if levels == nil {
		levels = h.levels
	}
	h.ladder = h.climb(levels)
	for _, t := range allTiers {
		h.kbps[t] = h.stream.Layer(t).Kbps
		h.asked[t] = h.kbps[t]
		h.trims[t].since = time.Time{}
	}
	h.mu.Unlock()
	for _, p := range h.list() {
		p.restart()
	}
}

// SetUpload changes the upload limit, in kbps. Zero: no limit.
func (h *Hub) SetUpload(kbps int) {
	h.mu.Lock()
	h.upload = kbps
	h.mu.Unlock()
}

// FPS is how many frames per second the main version delivered since the last question. Negative: it is off, or
// was off for a part of that time, because nobody needs it.
func (h *Hub) FPS() float64 {
	if n, err := strconv.ParseFloat(os.Getenv("GHOSTSEAT_TEST_FPS"), 64); err == nil { // A card that does not keep up.
		return n
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	passed := now.Sub(h.counted).Seconds()
	n := float64(h.frames)
	whole := !h.changed
	h.frames, h.counted, h.changed = 0, now, false
	if !h.active[media.Main] || !whole || passed <= 0 || passed > 10 {
		return -1
	}
	return n / passed
}

// Kbps is the current weight of the main version.
func (h *Hub) Kbps() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.kbps[media.Main]
}

func (h *Hub) list() []*Peer {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]*Peer, 0, len(h.peers))
	for _, p := range h.peers {
		out = append(out, p)
	}
	return out
}

// Offer answers someone's request to watch. A new request from the same person replaces the previous one. The answer
// and the addresses come out through OnEvent.
func (h *Hub) Offer(peer, call, sdp string) error {
	p, err := newPeer(h, peer, call)
	if err != nil {
		return err
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		p.close("")
		return nil
	}
	old := h.peers[peer]
	h.peers[peer] = p
	h.mu.Unlock()
	if old != nil {
		old.close("")
	}
	if err := p.answer(sdp); err != nil {
		h.drop(p, "failed")
		return err
	}
	return nil
}

// Candidate adds an address that arrived after the request.
func (h *Hub) Candidate(peer, call string, c webrtc.ICECandidateInit) error {
	if p := h.find(peer, call); p != nil {
		p.countTheirs(c.Candidate)
		return p.pc.AddICECandidate(c)
	}
	return nil
}

// Drop ends the sending to one person.
func (h *Hub) Drop(peer, call string) {
	if p := h.find(peer, call); p != nil {
		h.drop(p, "closed")
	}
}

func (h *Hub) find(peer, call string) *Peer {
	h.mu.Lock()
	defer h.mu.Unlock()
	if p := h.peers[peer]; p != nil && (call == "" || p.call == call) {
		return p
	}
	return nil
}

func (h *Hub) drop(p *Peer, state string) {
	h.mu.Lock()
	if h.peers[p.id] == p {
		delete(h.peers, p.id)
	}
	h.mu.Unlock()
	if state == "failed" {
		p.tellFailed()
	}
	p.close(state)
}

// Stats is a snapshot of each connected person.
func (h *Hub) Stats() []PeerStats {
	var out []PeerStats
	for _, p := range h.list() {
		if p.id != Preview {
			out = append(out, p.stats())
		}
	}
	return out
}

// Close ends every connection.
func (h *Hub) Close() {
	h.mu.Lock()
	h.closed = true
	h.mu.Unlock()
	h.cancel()
	h.wg.Wait()
	for _, p := range h.list() {
		h.drop(p, "closed")
	}
}
