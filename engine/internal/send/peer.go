// SPDX-License-Identifier: AGPL-3.0-only
// The bandwidth control and the clock of the frames come from Openlive, helper/internal/rtc/publisher.go
// (https://github.com/henriquefps/openlive).

package send

import (
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
	pionmedia "github.com/pion/webrtc/v4/pkg/media"

	"github.com/wycktor-dev/ghostseat/engine/internal/media"
)

const (
	// videoQueue is how many frames may wait per person: half a second at 60 fps. Beyond that, the queue is thrown away
	// and the video starts over at a full frame, without piling up delay.
	videoQueue = 30
	audioQueue = 25
	// answerWait is how long the answer waits for the first addresses, so they go together.
	answerWait = 200 * time.Millisecond
	streamID   = "ghostseat"
)

// Path is the way the connection chose. It carries no addresses, only their kind.
type Path struct {
	Local  string `json:"local"`
	Remote string `json:"remote"`
	IPv6   bool   `json:"ipv6"`
	// Straight over the same network, without going through the internet.
	LAN bool `json:"lan"`
}

// PeerStats is a snapshot of the sending to one person.
type PeerStats struct {
	Peer         string  `json:"peer"`
	Connected    bool    `json:"connected"`
	SentKbps     int     `json:"sentKbps"`
	EstimateKbps int     `json:"estimateKbps"`
	Loss         float64 `json:"loss"`
	RTTms        int     `json:"rttMs"`
	Dropped      int     `json:"dropped"`
	// Light: gets the light version, for a slow connection or for watching small. Thin: the same size, with less weight.
	Light bool `json:"light"`
	Thin  bool `json:"thin,omitempty"`
	// Why: the last reason this connection took less, "loss" or "delay", for a while after it. Small: they watch in a small tile.
	Why   string `json:"why,omitempty"`
	Small bool   `json:"small,omitempty"`
	Path  *Path  `json:"path,omitempty"`
}

// Peer is the connection with a person who is watching.
type Peer struct {
	hub      *Hub
	id, call string
	asked    time.Time
	pc       *webrtc.PeerConnection
	video    *webrtc.TrackLocalStaticSample
	audio    *webrtc.TrackLocalStaticSample
	videoIn  chan media.EncodedFrame
	audioIn  chan media.EncodedFrame

	mu        sync.Mutex
	estimator cc.BandwidthEstimator
	rate      *RateController
	recovery  recovery
	// sentKbps is the average of the last second. stepBytes and stepAt are where the count stopped.
	sentKbps  float64
	stepBytes int
	stepAt    time.Time
	connected bool
	everUp    bool
	choice    chooser
	// tier is the version this person should get, and sending the one they are getting: the old one goes on until the
	// first full frame of the new one, or the picture would stop while its encoder starts.
	tier, sending media.Tier
	// view is what the person is seeing: large, a thumbnail or nothing.
	view string
	// pick is the quality this person asked for by name, or empty for the one of the stream.
	pick string
	// channel is where the viewer talks, and told the last answer about pick.
	channel *webrtc.DataChannel
	told    string
	// kbps is what the connection takes now, and weak what the viewer was last told about it.
	kbps int
	weak bool
	// behindAt is since when the connection does not take the full weight.
	behindAt time.Time
	// askedAt is when a full frame was last asked for because of this connection.
	askedAt time.Time
	// needKey: the next frame sent has to be a full one.
	needKey   bool
	dropped   int
	bytes     int
	lastBytes int
	lastStats time.Time
	loss      float64
	// toldAt is when the log last got a line about trouble in this connection.
	toldAt time.Time

	// own and theirs count the kinds of address each side found, for the log.
	own, theirs map[string]int

	done chan struct{}
	once sync.Once
}

func newPeer(h *Hub, id, call string) (*Peer, error) {
	p := &Peer{
		hub: h, id: id, call: call, asked: time.Now(), needKey: true, lastStats: time.Now(),
		videoIn: make(chan media.EncodedFrame, videoQueue),
		audioIn: make(chan media.EncodedFrame, audioQueue),
		done:    make(chan struct{}),
		own:     map[string]int{}, theirs: map[string]int{},
	}
	start := h.ceiling()
	p.rate = newRate(h.stream.Info().Kbps, start)
	api, err := p.newAPI(start)
	if err != nil {
		return nil, err
	}
	if p.pc, err = api.NewPeerConnection(webrtc.Configuration{ICEServers: h.cfg.ICEServers, BundlePolicy: webrtc.BundlePolicyMaxBundle}); err != nil {
		return nil, fmt.Errorf("create connection: %w", err)
	}
	if err := p.addTracks(); err != nil {
		_ = p.pc.Close()
		return nil, err
	}
	p.pc.OnDataChannel(func(d *webrtc.DataChannel) {
		p.mu.Lock()
		p.channel = d
		p.mu.Unlock()
		d.OnMessage(func(m webrtc.DataChannelMessage) {
			if m.IsString && len(m.Data) < 16 {
				p.onView(string(m.Data))
			}
		})
	})
	p.pc.OnICECandidate(p.onCandidate)
	p.pc.OnConnectionStateChange(p.onState)
	return p, nil
}

// minRate is the floor of the bandwidth estimate: below it not even the light version helps.
const minRate = 200

func newRate(kbps, start int) *RateController {
	return NewRateController(RateConfig{MinKbps: minRate, MaxKbps: kbps}, start)
}

// restart starts the estimate over after a change of quality.
func (p *Peer) restart() {
	p.mu.Lock()
	p.rate = newRate(p.hub.stream.Info().Kbps, p.hub.ceiling())
	p.recovery = recovery{}
	p.needKey = true
	tier := p.sending
	p.mu.Unlock()
	// The first full frame of the new encoder may have passed already. Without another one, the picture stood still until
	// the viewer gave up waiting, three seconds later.
	p.hub.keyframes[tier].Request()
}

// What the viewer tells about their tile, over the data channel.
const (
	viewBig  = "large"
	viewMini = "small"
	viewNone = "none"
)

// pickPrefix comes before the name of a quality, as in "q:720p30". Nothing after it: the one of the stream.
const pickPrefix = "q:"

// oldViews are the words viewers up to 0.6 send.
var oldViews = map[string]string{"grande": viewBig, "mini": viewMini, "nada": viewNone} // english-ok

func (p *Peer) onView(v string) {
	if name, ok := strings.CutPrefix(v, pickPrefix); ok {
		if _, known := media.Qualities[name]; !known {
			name = ""
		}
		p.mu.Lock()
		p.pick = name
		p.mu.Unlock()
		return
	}
	if now, ok := oldViews[v]; ok {
		v = now
	}
	if v != viewBig && v != viewMini && v != viewNone {
		return
	}
	p.mu.Lock()
	back := p.view == viewNone && v != viewNone
	p.view = v
	tier := p.tier
	if back {
		p.needKey = true
	}
	p.mu.Unlock()
	if back {
		p.hub.keyframes[tier].Request()
	}
}

// measure updates how much this connection can take, in kbps. on false: gets no video now.
func (p *Peer) measure(now time.Time, ceiling int) (kbps int, on bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.connected || p.view == viewNone {
		return 0, false
	}
	if p.estimator == nil {
		return 0, true
	}
	if dt := now.Sub(p.stepAt); !p.stepAt.IsZero() && dt > 0 {
		rate := float64(p.bytes-p.stepBytes) * 8 / float64(dt.Milliseconds()+1)
		p.sentKbps += (rate - p.sentKbps) * min(dt.Seconds(), 1)
	}
	p.stepAt, p.stepBytes = now, p.bytes
	estimate := p.estimator.GetTargetBitrate()
	target := min(p.rate.Step(now, estimate, p.loss).Kbps, ceiling)
	p.kbps = p.recovery.step(now, estimate, p.loss, int(p.sentKbps), target, ceiling)
	if p.id != Preview && p.recovery.badAt.Equal(now) && p.recovery.why != "" {
		p.tell(now, "stutter: trouble in a connection", "why", p.recovery.why, "estimate", estimate/1000, "taking", p.kbps)
	}
	return p.kbps, true
}

// show sends a certain version, whatever the connection takes.
func (p *Peer) show(tier media.Tier) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if tier != p.tier {
		p.tier = tier
		p.hub.keyframes[tier].Request()
	}
}

// choose picks the version of this person.
func (p *Peer) choose(now time.Time, full [len(allTiers)]media.Layer, picks map[string]media.Tier, r room) (tier media.Tier) {
	p.mu.Lock()
	defer p.mu.Unlock()
	low := full[media.Low]
	// What this person gets with a good connection.
	best, picked := picks[p.pick]
	if !picked || full[best].Kbps == 0 {
		best = media.Main
	}
	switch {
	case low.Kbps == 0:
		tier = media.Main
	case p.view == viewMini:
		tier = media.Low
	case p.kbps > 0:
		r.floor, r.low = full[best].MinKbps, low.Kbps
		if best != media.Main {
			r.full = full[best].Kbps
			r.card = false // A quality picked by hand has no versions apart: it adapts for the few who share it.
		}
		if !p.hub.cfg.Adapt {
			r.card = true // Only to know who falls behind: nothing changes.
		}
		if tier = p.choice.step(now, p.kbps, p.loss, r); tier == media.Main || low.Kbps >= full[best].Kbps || !p.hub.cfg.Adapt {
			tier = best // Also when it is already lighter than the light one.
		}
		if p.choice.tier == media.Main {
			p.behindAt = time.Time{}
		} else if p.behindAt.IsZero() {
			p.behindAt = now
		}
		if p.needKey && !p.behindAt.IsZero() && p.mayAsk(now) {
			p.hub.keyframes[p.sending].Request() // The one it could not ask for before.
		}
		p.tellWeak(!p.behindAt.IsZero() && now.Sub(p.behindAt) >= tellWeakAfter)
	}
	if tier != p.tier {
		p.tier = tier
		p.hub.keyframes[tier].Request()
	}
	return tier
}

// tellWeakAfter is how long a connection stays short before its viewer hears about it.
const tellWeakAfter = 4 * time.Second

// askEvery is the shortest time between two full frames asked for by a connection that is falling behind.
const askEvery = 2 * time.Second

// tellWeak lets the viewer know that their connection does not take what they are watching, and when it does again.
func (p *Peer) tellWeak(weak bool) {
	if p.weak == weak || p.channel == nil {
		return
	}
	p.weak = weak
	word := "net:ok"
	if weak {
		word = "net:weak"
	}
	_ = p.channel.SendText(word)
}

// wants is the quality asked for, while this person is really watching.
func (p *Peer) wants() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.connected || p.view == viewNone || p.view == viewMini || p.id == Preview {
		return ""
	}
	return p.pick
}

// takes says how much the connection of this person can take, and the version chosen for it.
func (p *Peer) takes() (kbps int, tier media.Tier) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.kbps, p.choice.tier
}

// wantsMain says if this person gets the quality of the stream when the connection allows.
func (p *Peer) wantsMain(picks map[string]media.Tier) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	t, picked := picks[p.pick]
	return p.view != viewMini && (!picked || t == media.Main)
}

// answerPick tells the viewer when their choice cannot be served now, and when it can again.
func (p *Peer) answerPick(denied map[string]bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	answer := ""
	if denied[p.pick] {
		answer = "no:" + p.pick
	}
	if p.told == answer || p.channel == nil {
		return
	}
	p.told = answer
	if answer != "" {
		_ = p.channel.SendText(answer)
	}
}

// current is the version still going out to this person.
func (p *Peer) current() media.Tier {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.sending
}

func (p *Peer) newAPI(start int) (*webrtc.API, error) {
	m := &webrtc.MediaEngine{}
	if err := m.RegisterDefaultCodecs(); err != nil {
		return nil, err
	}
	ir := &interceptor.Registry{}
	target := p.hub.stream.Info().Kbps * 1000
	controller, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
		return gcc.NewSendSideBWE(
			gcc.SendSideBWEInitialBitrate(start*1000*100/85),
			gcc.SendSideBWEMinBitrate(200_000),
			// With room for the bitrate to go up during the stream, up to the highest value in the settings.
			gcc.SendSideBWEMaxBitrate(max(target*2, 110_000_000)),
			gcc.SendSideBWEPacer(newPacer(start)),
		)
	})
	if err != nil {
		return nil, err
	}
	controller.OnNewPeerConnection(func(_ string, e cc.BandwidthEstimator) {
		p.mu.Lock()
		p.estimator = e
		p.mu.Unlock()
	})
	ir.Add(controller)
	if err := webrtc.ConfigureTWCCHeaderExtensionSender(m, ir); err != nil {
		return nil, err
	}
	if err := webrtc.RegisterDefaultInterceptors(m, ir); err != nil {
		return nil, err
	}
	var se webrtc.SettingEngine
	// A short drop does not end it: the connection comes back by itself if the network returns within 20 seconds.
	se.SetICETimeouts(4*time.Second, 20*time.Second, 2*time.Second)
	if p.hub.cfg.Setting != nil {
		p.hub.cfg.Setting(&se)
	}
	if spec := os.Getenv("GHOSTSEAT_TEST_NET"); spec != "" && p.id != Preview {
		n, err := newSlowNet(spec)
		if err != nil {
			return nil, fmt.Errorf("GHOSTSEAT_TEST_NET: %w", err)
		}
		se.SetNet(n)
	}
	return webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(ir), webrtc.WithSettingEngine(se)), nil
}

func (p *Peer) addTracks() error {
	add := func(c webrtc.RTPCodecCapability, id string) (*webrtc.TrackLocalStaticSample, *webrtc.RTPSender, error) {
		t, err := webrtc.NewTrackLocalStaticSample(c, id, streamID)
		if err != nil {
			return nil, nil, err
		}
		tr, err := p.pc.AddTransceiverFromTrack(t, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly})
		if err != nil {
			return nil, nil, err
		}
		return t, tr.Sender(), nil
	}
	v, vs, err := add(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
		SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
	}, "video")
	if err != nil {
		return fmt.Errorf("video track: %w", err)
	}
	p.video = v
	go p.readRTCP(vs, true)
	if p.hub.stream.Audio() != nil {
		a, as, err := add(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio")
		if err != nil {
			return fmt.Errorf("sound track: %w", err)
		}
		p.audio = a
		go p.readRTCP(as, false)
	}
	return nil
}

func (p *Peer) answer(sdp string) error {
	p.countTheirs(sdp)
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp}); err != nil {
		return fmt.Errorf("invalid request: %w", err)
	}
	ans, err := p.pc.CreateAnswer(nil)
	if err != nil {
		return fmt.Errorf("answer: %w", err)
	}
	gathered := webrtc.GatheringCompletePromise(p.pc)
	if err := p.pc.SetLocalDescription(ans); err != nil {
		return fmt.Errorf("answer: %w", err)
	}
	go p.writeVideo()
	go p.writeAudio()
	go func() {
		select {
		case <-gathered:
		case <-time.After(answerWait):
		case <-p.done:
			return
		}
		// The addresses found so far go in the answer. The others follow later.
		p.emit(Event{Kind: KindAnswer, SDP: p.pc.LocalDescription().SDP})
		select {
		case <-time.After(p.hub.cfg.GiveUp):
			p.mu.Lock()
			up := p.everUp
			p.mu.Unlock()
			if !up {
				p.hub.drop(p, "failed")
			}
		case <-p.done:
		}
	}()
	return nil
}

// kinds finds the kind of each UDP address in an offer or in a candidate line.
var kinds = regexp.MustCompile(`(?im)candidate:\S+ \d+ udp .* typ (\w+)`)

func (p *Peer) count(where map[string]int, kind string) {
	p.mu.Lock()
	where[kind]++
	p.mu.Unlock()
}

func (p *Peer) countTheirs(text string) {
	for _, m := range kinds.FindAllStringSubmatch(text, -1) {
		p.count(p.theirs, m[1])
	}
}

// tellFailed writes to the log what each side had when the connection never came up.
func (p *Peer) tellFailed() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.everUp {
		p.hub.cfg.Log.Info("a viewer could not connect", "here", fmt.Sprint(p.own), "there", fmt.Sprint(p.theirs))
	}
}

func (p *Peer) emit(e Event) {
	e.Peer, e.Call = p.id, p.call
	p.hub.cfg.OnEvent(e)
}

func (p *Peer) onCandidate(c *webrtc.ICECandidate) {
	if c == nil {
		return
	}
	p.count(p.own, c.Typ.String())
	init := c.ToJSON()
	p.emit(Event{Kind: KindCandidate, Candidate: &init})
}

func (p *Peer) onState(s webrtc.PeerConnectionState) {
	switch s {
	case webrtc.PeerConnectionStateConnected:
		p.mu.Lock()
		first := !p.everUp
		p.connected, p.everUp, p.needKey = true, true, true
		tier := p.tier
		p.mu.Unlock()
		p.hub.keyframes[tier].Request()
		e := Event{Kind: KindState, State: "connected", Path: p.path()}
		if first {
			e.After = time.Since(p.asked)
		}
		p.emit(e)
	case webrtc.PeerConnectionStateDisconnected:
		p.mu.Lock()
		p.connected = false
		p.mu.Unlock()
		p.emit(Event{Kind: KindState, State: "lost"})
	case webrtc.PeerConnectionStateFailed:
		go p.hub.drop(p, "failed")
	case webrtc.PeerConnectionStateClosed:
		go p.hub.drop(p, "closed")
	}
}

func (p *Peer) close(state string) {
	p.once.Do(func() {
		close(p.done)
		_ = p.pc.Close()
		if state != "" {
			p.emit(Event{Kind: KindState, State: state})
		}
	})
}

// tell writes to the log, once in a while, what may have frozen the picture of a viewer. Never who. Call it with the
// lock.
func (p *Peer) tell(now time.Time, what string, with ...any) {
	if now.Sub(p.toldAt) < tellEvery {
		return
	}
	p.toldAt = now
	p.hub.cfg.Log.Info(what, append(with, "loss", fmt.Sprintf("%.0f%%", p.loss*100), "sent", int(p.sentKbps))...)
}

// mayAsk says if this connection may ask for a full frame now. Everyone who shares the version gets it, and it takes
// weight from the others: whoever is falling behind asks for few. Call it with the lock.
func (p *Peer) mayAsk(now time.Time) bool {
	if !p.behindAt.IsZero() && now.Sub(p.askedAt) < askEvery {
		return false
	}
	p.askedAt = now
	return true
}

// pushVideo never waits: whoever has a slow connection does not delay the others.
func (p *Peer) pushVideo(f media.EncodedFrame) {
	p.mu.Lock()
	if !p.connected || p.view == viewNone {
		// The next ones depend on this one, which was not sent.
		p.needKey = true
		p.mu.Unlock()
		return
	}
	if f.Keyframe && f.Tier == p.tier {
		p.sending = p.tier
	}
	if f.Tier != p.sending || (p.needKey && !f.Keyframe) {
		p.mu.Unlock()
		return
	}
	select {
	case p.videoIn <- f:
		p.needKey = false
		p.mu.Unlock()
		return
	default:
	}
	// The queue filled up: throw away what is old and start over at the next full frame.
	for empty := false; !empty; {
		select {
		case <-p.videoIn:
			p.dropped++
		default:
			empty = true
		}
	}
	p.dropped++
	p.needKey = true
	p.tell(time.Now(), "stutter: a connection did not keep up, skipping to the next full frame")
	ask := p.mayAsk(time.Now())
	p.mu.Unlock()
	if ask {
		p.hub.keyframes[f.Tier].Request()
	}
}

func (p *Peer) pushAudio(f media.EncodedFrame) {
	if p.audio == nil {
		return
	}
	select {
	case p.audioIn <- f:
	default:
	}
}

func (p *Peer) writeVideo() {
	var clock media.FrameClock
	for {
		select {
		case f := <-p.videoIn:
			// The timestamp follows the real gap between frames, not 1/fps: otherwise whoever watches piles up delay when the
			// capture skips frames.
			if gap := clock.Gap(f.PTS, time.Now()); gap > 0 {
				_ = p.video.WriteSample(pionmedia.Sample{Duration: gap})
			}
			if err := p.video.WriteSample(pionmedia.Sample{Data: f.Data}); err != nil && !errors.Is(err, io.ErrClosedPipe) {
				p.hub.cfg.Log.Debug("send video", "err", err)
			}
			p.mu.Lock()
			p.bytes += len(f.Data)
			p.mu.Unlock()
		case <-p.done:
			return
		}
	}
}

func (p *Peer) writeAudio() {
	if p.audio == nil {
		return
	}
	var clock audioTrack
	for {
		select {
		case f := <-p.audioIn:
			skip, ok := clock.gap(f.PTS, f.Duration)
			if !ok {
				continue
			}
			if skip > 0 {
				_ = p.audio.WriteSample(pionmedia.Sample{Duration: skip})
			}
			if err := p.audio.WriteSample(pionmedia.Sample{Data: f.Data, Duration: f.Duration}); err != nil && !errors.Is(err, io.ErrClosedPipe) {
				p.hub.cfg.Log.Debug("send sound", "err", err)
			}
		case <-p.done:
			return
		}
	}
}

// readRTCP reads what the person answers: requests for a full frame and packet loss.
func (p *Peer) readRTCP(s *webrtc.RTPSender, video bool) {
	for {
		pkts, _, err := s.ReadRTCP()
		if err != nil {
			return
		}
		if !video {
			continue
		}
		for _, pkt := range pkts {
			switch pkt := pkt.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				p.mu.Lock()
				ask, tier := p.mayAsk(time.Now()), p.sending
				p.mu.Unlock()
				if ask {
					p.hub.keyframes[tier].Request()
				}
			case *rtcp.ReceiverReport:
				for _, r := range pkt.Reports {
					p.mu.Lock()
					p.loss = float64(r.FractionLost) / 256
					p.mu.Unlock()
				}
			}
		}
	}
}

func (p *Peer) stats() PeerStats {
	path, rtt := p.path(), 0
	if t := p.iceTransport(); t != nil {
		if s, ok := t.GetSelectedCandidatePairStats(); ok {
			rtt = int(s.CurrentRoundTripTime * 1000)
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	out := PeerStats{Peer: p.id, Connected: p.connected, Loss: p.loss, RTTms: rtt, Dropped: p.dropped, Light: p.sending == media.Low, Thin: p.sending == media.Thin || p.sending == media.Slim, Small: p.view == viewMini, Path: path}
	if p.recovery.why != "" && (out.Light || out.Thin || now.Sub(p.recovery.badAt) < 10*time.Second) {
		out.Why = p.recovery.why
	}
	if ms := now.Sub(p.lastStats).Milliseconds(); ms > 0 {
		out.SentKbps = int(int64(p.bytes-p.lastBytes) * 8 / ms)
	}
	p.lastBytes, p.lastStats = p.bytes, now
	if p.estimator != nil {
		out.EstimateKbps = p.estimator.GetTargetBitrate() / 1000
	}
	return out
}

func (p *Peer) iceTransport() *webrtc.ICETransport {
	for _, s := range p.pc.GetSenders() {
		if t := s.Transport(); t != nil {
			return t.ICETransport()
		}
	}
	return nil
}

func (p *Peer) path() *Path {
	t := p.iceTransport()
	if t == nil {
		return nil
	}
	pair, err := t.GetSelectedCandidatePair()
	if err != nil || pair == nil {
		return nil
	}
	out := &Path{Local: pair.Local.Typ.String(), Remote: pair.Remote.Typ.String()}
	// Two local addresses only reach each other without going through the internet. Public IPv6 is the exception: it is
	// also a "host", whether the person is in the same home or far away.
	out.LAN = out.Local == "host" && out.Remote == "host"
	if a, err := netip.ParseAddr(pair.Remote.Address); err == nil {
		out.IPv6 = a.Is6() && !a.Is4In6()
		out.LAN = a.IsPrivate() || a.IsLoopback() || a.IsLinkLocalUnicast() || (out.LAN && !out.IPv6)
	}
	return out
}
