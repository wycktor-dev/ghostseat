// SPDX-License-Identifier: AGPL-3.0-only

// The engine captures, encodes and sends. It does not talk to the network to organise itself: the app
// controls it, with one JSON message per line on standard input and output.
// When the input closes (the app closed or crashed), the engine ends.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"os"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/wycktor-dev/ghostseat/engine/internal/audio"
	"github.com/wycktor-dev/ghostseat/engine/internal/bridge"
	"github.com/wycktor-dev/ghostseat/engine/internal/covered"
	"github.com/wycktor-dev/ghostseat/engine/internal/floating"
	"github.com/wycktor-dev/ghostseat/engine/internal/media"
	"github.com/wycktor-dev/ghostseat/engine/internal/nat"
	"github.com/wycktor-dev/ghostseat/engine/internal/parent"
	"github.com/wycktor-dev/ghostseat/engine/internal/send"
	"github.com/wycktor-dev/ghostseat/engine/internal/usage"
)

// longestEnd is how long the engine has to close after the app is gone. The app itself waits a little longer.
const longestEnd = 3 * time.Second

// version is set when the installer is built.
var version = "dev"

// in is a request from the app.
type in struct {
	Op string `json:"op"`
	// start
	Source   string `json:"source"` // "screen", "window" ou "test"
	Quality  string `json:"quality"`
	Audio    bool   `json:"audio"`
	Software bool   `json:"software"`
	// Upload is the upload limit, in kbps, all viewers added up. Also valid in "tune".
	Upload int `json:"upload"`
	// Bitrate is the bitrate ceiling, in kbps. Zero: the one of the quality. Reduced: the quality asked for is
	// already lower than the chosen one, for lack of resources.
	Bitrate int `json:"bitrate"`
	// Levels are the steps of the automatic bitrate, in kbps, from the lowest to the highest. Bitrate is the highest.
	Levels  []int `json:"levels"`
	Reduced bool  `json:"reduced"`
	// Cores ties the engine to some CPU cores.
	Cores int `json:"cores"`
	// What was picked in the app's own list (Windows).
	Window  uint64             `json:"window"`
	Monitor media.Rect         `json:"monitor"`
	Title   string             `json:"title"`
	ICE     []webrtc.ICEServer `json:"ice"`
	// offer, candidate, drop
	Peer      string                   `json:"peer"`
	Call      string                   `json:"call"`
	SDP       string                   `json:"sdp"`
	Candidate *webrtc.ICECandidateInit `json:"candidate"`
	// nat, bridge
	STUN []string `json:"stun"`
	// float
	Float floating.Request `json:"float"`
	// drag
	On bool `json:"on"`
}

// out is a notice to the app.
type out struct {
	Ev      string      `json:"ev"`
	Version string      `json:"version,omitempty"`
	Info    *media.Info `json:"info,omitempty"`
	Label   string      `json:"label,omitempty"`
	// Preview: it can be shown without a mirror inside a mirror.
	Preview   bool                     `json:"preview,omitempty"`
	Sound     *audio.Sound             `json:"sound,omitempty"`
	Hidden    *bool                    `json:"hidden,omitempty"`
	Covered   *bool                    `json:"covered,omitempty"`
	Kbps      int                      `json:"kbps,omitempty"`
	FPS       float64                  `json:"fps,omitempty"`
	Want      float64                  `json:"want,omitempty"` // The frames per second there were to send. Zero: the pace of the stream.
	Usage     *usage.Now               `json:"usage,omitempty"`
	Best      string                   `json:"best,omitempty"`
	Screen    bool                     `json:"screen,omitempty"`
	Peer      string                   `json:"peer,omitempty"`
	Call      string                   `json:"call,omitempty"`
	SDP       string                   `json:"sdp,omitempty"`
	Candidate *webrtc.ICECandidateInit `json:"candidate,omitempty"`
	State     string                   `json:"state,omitempty"`
	AfterMs   int64                    `json:"afterMs,omitempty"`
	Path      *send.Path               `json:"path,omitempty"`
	Peers     []send.PeerStats         `json:"peers,omitempty"`
	NAT       *nat.Report              `json:"nat,omitempty"`
	Bridge    *bridge.Access           `json:"bridge,omitempty"`
	Float     *floating.Result         `json:"float,omitempty"`
	Error     string                   `json:"error,omitempty"`
}

type engine struct {
	log *slog.Logger

	outMu sync.Mutex
	enc   *json.Encoder

	mu     sync.Mutex
	stream media.Stream
	hub    *send.Hub
	stop   context.CancelFunc
	// opening cancels the system picker that is still open.
	opening context.CancelFunc
	turn    int
	// ctx is the one of the stream on air, and changing says the person is picking another source for it.
	ctx      context.Context
	changing bool
	// benching cancels the test of the computer.
	benching context.CancelFunc
	// bridge is the second way out for the interface, open until the engine closes.
	bridge *bridge.Bridge
	// letGo ends the dragging of the floating window.
	letGo context.CancelFunc
}

func (e *engine) emit(o out) {
	e.outMu.Lock()
	defer e.outMu.Unlock()
	if err := e.enc.Encode(o); err != nil {
		// Nobody is listening: the app is gone.
		end()
	}
}

func (e *engine) fail(op string, err error) {
	e.log.Error(op, "err", err)
	e.emit(out{Ev: "error", State: op, Error: err.Error()})
}

func (e *engine) handle(m in) error {
	switch m.Op {
	case "start":
		e.quitBench()
		e.open(m)
		return nil
	case "stop":
		e.halt("")
		return nil
	case "tune":
		return e.tune(m)
	case "source":
		e.change(m)
		return nil
	case "float":
		go func() {
			r, err := floating.Apply(context.Background(), parent.PID(), m.Float)
			if err != nil {
				e.log.Info("floating window", "err", err)
			}
			e.emit(out{Ev: "float", Float: &r})
		}()
		return nil
	case "drag":
		e.drag(m.On)
		return nil
	case "bench":
		e.quitBench()
		ctx, cancel := context.WithCancel(context.Background())
		e.mu.Lock()
		e.benching = cancel
		e.mu.Unlock()
		go func() {
			defer cancel()
			best, info := media.Benchmark(ctx, e.log)
			e.emit(out{Ev: "bench", Best: best, Info: &info})
		}()
		return nil
	case "bridge":
		return e.bridgeFor(m.STUN)
	case "nat":
		go func() {
			r := nat.Check(context.Background(), m.STUN)
			e.emit(out{Ev: "nat", NAT: &r})
		}()
		return nil
	}
	e.mu.Lock()
	hub := e.hub
	e.mu.Unlock()
	if hub == nil {
		return nil // The stream ended while the request was on its way.
	}
	switch m.Op {
	case "offer":
		return hub.Offer(m.Peer, m.Call, m.SDP)
	case "candidate":
		if m.Candidate == nil {
			return errors.New("no address")
		}
		return hub.Candidate(m.Peer, m.Call, *m.Candidate)
	case "drop":
		hub.Drop(m.Peer, m.Call)
		return nil
	}
	return fmt.Errorf("unknown request: %q", m.Op)
}

// bridgeFor opens the second way out, or gives the one that is already open.
func (e *engine) bridgeFor(stun []string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.bridge == nil {
		b, err := bridge.Open(stun)
		if err != nil {
			return err
		}
		e.bridge = b
		e.log.Info("bridge for the window: open")
	}
	e.emit(out{Ev: "bridge", Bridge: &e.bridge.Access})
	return nil
}

// quitBench ends the test of the computer. Next to a real stream it would steal from it, and measure wrong.
func (e *engine) quitBench() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.benching != nil {
		e.benching()
	}
}

// drag makes the floating window follow the mouse, or lets go of it.
func (e *engine) drag(on bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.letGo != nil {
		e.letGo()
		e.letGo = nil
	}
	if !on {
		return
	}
	// Nobody drags a window for this long: the notice of letting go was lost.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	e.letGo = cancel
	go func() {
		defer cancel()
		if err := floating.Drag(ctx, parent.PID()); err != nil {
			e.log.Info("drag the floating window", "err", err)
		}
	}()
}

// open starts a stream without holding up the reading of requests: the person may take minutes in the
// picker, or give up in the app.
func (e *engine) open(m in) {
	e.halt("")
	if err := usage.Limit(m.Cores); err != nil {
		e.log.Warn("limit the cores", "err", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.mu.Lock()
	e.turn++
	turn := e.turn
	e.opening = cancel
	e.mu.Unlock()
	go func() {
		stream, label, err := e.source(ctx, m)
		e.mu.Lock()
		mine := e.turn == turn && ctx.Err() == nil
		if e.turn == turn {
			e.opening = nil
		}
		e.mu.Unlock()
		if err == nil && !mine {
			_ = stream.Stop()
		}
		if !mine {
			cancel()
			return
		}
		if err != nil {
			cancel()
			e.log.Error("start", "err", err)
			e.emit(out{Ev: "error", State: "start", Error: code(err)})
			return
		}
		go func() {
			err := covered.Watch(ctx, parent.PID(), func(on bool) { e.emit(out{Ev: "covered", Covered: &on}) })
			if err != nil {
				e.log.Info("the preview will not know when the app is covered", "err", err)
			}
		}()
		e.live(ctx, cancel, m, stream, label)
	}()
}

// tune changes the quality or the upload limit in the middle of a stream.
func (e *engine) tune(m in) error {
	e.mu.Lock()
	hub := e.hub
	screen, ok := e.stream.(media.Screen)
	e.mu.Unlock()
	if hub == nil {
		return nil
	}
	hub.SetUpload(m.Upload)
	if !ok || m.Quality == "" {
		return nil
	}
	q, err := media.FindQuality(m.Quality)
	if err != nil {
		return err
	}
	q = q.WithBitrate(m.Bitrate)
	go func() {
		if err := screen.SetQuality(q); err != nil {
			e.log.Warn("change the quality", "err", err)
			return
		}
		hub.Reset(m.Levels)
		info := screen.Info()
		e.emit(out{Ev: "changed", Info: &info})
	}()
	return nil
}

// change swaps what is being shared. The current source stays on air while the person picks.
func (e *engine) change(m in) {
	e.mu.Lock()
	screen, ok := e.stream.(media.Screen)
	ctx, hub := e.ctx, e.hub
	if !ok || e.changing {
		e.mu.Unlock()
		return
	}
	e.changing = true
	e.mu.Unlock()
	go func() {
		err := screen.SetSource(ctx, media.Choice{
			Kind: media.SourceKind(m.Source), Audio: m.Audio,
			Window: m.Window, Monitor: m.Monitor, Title: m.Title,
		})
		e.mu.Lock()
		e.changing = false
		e.mu.Unlock()
		if err != nil {
			e.log.Warn("change the source", "err", err)
			hub.Reset(nil) // The one before is back on air, from a new full frame.
			e.emit(out{Ev: "source", Error: code(err)})
			return
		}
		hub.Reset(nil)
		info := screen.Info()
		e.emit(out{Ev: "source", Info: &info, Label: screen.Label(), Preview: screen.SafePreview()})
	}()
}

func (e *engine) source(ctx context.Context, m in) (media.Stream, string, error) {
	switch m.Source {
	case "test":
		s, err := media.NewClip()
		return s, "", err
	case "screen", "window":
		q, err := media.FindQuality(m.Quality)
		if err != nil {
			return nil, "", err
		}
		s, err := media.StartScreen(ctx, media.ScreenOptions{
			Kind: media.SourceKind(m.Source), Quality: q.WithBitrate(m.Bitrate), Audio: m.Audio, Self: parent.PID(), Software: m.Software,
			Window: m.Window, Monitor: m.Monitor, Title: m.Title,
			Pattern: os.Getenv("GHOSTSEAT_TEST_IMAGE"), Tone: os.Getenv("GHOSTSEAT_TEST_SOUND") != "", Log: e.log,
			OnSound:  func(s audio.Sound) { e.emit(out{Ev: "sound", Sound: &s}) },
			OnHidden: func(on bool) { e.emit(out{Ev: "hidden", Hidden: &on}) },
		})
		if err != nil {
			return nil, "", err
		}
		return s, s.Label(), nil
	}
	return nil, "", fmt.Errorf("unknown source: %q", m.Source)
}

// code sums up the error, for the app to choose the text.
func code(err error) string {
	for e, c := range map[error]string{
		media.ErrCancelled: "cancelled", media.ErrEnded: "window_closed", media.ErrStalled: "capture_stalled",
		media.ErrNoEncoder: "no_encoder", media.ErrUnavailable: "no_capture",
	} {
		if errors.Is(err, e) {
			return c
		}
	}
	return "capture"
}

func (e *engine) live(ctx context.Context, cancel context.CancelFunc, m in, stream media.Stream, label string) {
	hub := send.NewHub(send.Config{ICEServers: m.ICE, Log: e.log, UploadKbps: m.Upload, Levels: m.Levels, OnEvent: func(ev send.Event) {
		e.emit(out{Ev: ev.Kind, Peer: ev.Peer, Call: ev.Call, SDP: ev.SDP, Candidate: ev.Candidate, State: ev.State, AfterMs: ev.After.Milliseconds(), Path: ev.Path})
	}}, stream)
	e.mu.Lock()
	e.stream, e.hub, e.stop, e.ctx = stream, hub, cancel, ctx
	e.mu.Unlock()
	info := stream.Info()
	preview := true
	screen, _ := stream.(media.Screen)
	if screen != nil {
		preview = screen.SafePreview()
	}
	e.emit(out{Ev: "started", Info: &info, Label: label, Preview: preview})
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	var meter usage.Meter
	meter.Read()
	hub.FPS()
	var missing shortfall
	var owed due
	for {
		select {
		case <-tick.C:
			used := meter.Read()
			fps := hub.FPS()
			want := 0.0
			if screen != nil {
				want = owed.rate(time.Now(), screen)
			}
			e.emit(out{Ev: "stats", Peers: hub.Stats(), Kbps: hub.Kbps(), FPS: fps, Want: want, Usage: &used})
			if screen == nil {
				continue
			}
			if want == 0 {
				want = float64(screen.Info().FPS)
			}
			if in, out, ok := missing.add(time.Now(), screen.Captured(), fps, want); ok {
				e.log.Info("stutter: few frames per second", "captured", math.Round(in), "encoded", math.Round(out), "wanted", math.Round(want))
				go screen.Diagnose()
			}
		case err, ok := <-stream.Err():
			if ok && err != nil {
				e.log.Error("the capture ended", "err", err)
				e.halt(code(err))
			}
			return
		case <-ctx.Done():
			return
		}
	}
}

func (e *engine) halt(why string) {
	e.mu.Lock()
	stream, hub, cancel := e.stream, e.hub, e.stop
	e.stream, e.hub, e.stop = nil, nil, nil
	if e.opening != nil {
		e.opening()
		e.opening = nil
	}
	e.turn++
	e.mu.Unlock()
	if hub == nil {
		return
	}
	cancel()
	hub.Close()
	if err := stream.Stop(); err != nil {
		e.log.Warn("stop the capture", "err", err)
	}
	e.emit(out{Ev: "stopped", Error: why})
}

// check says if the engine has everything it needs to stream here. The app asks before choosing between the
// system's GStreamer and the one that came in the installer.
func check() int {
	missing := media.Missing()
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"missing": missing, "encoders": media.AvailableEncoders(), "version": version})
	if len(missing) > 0 {
		return 3
	}
	return 0
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--check" {
		os.Exit(check())
	}
	if len(os.Args) > 1 && os.Args[1] == "--minimized" {
		_ = json.NewEncoder(os.Stdout).Encode(media.MinimizedWindows())
		return
	}
	level := slog.LevelInfo
	if os.Getenv("GHOSTSEAT_DEBUG") != "" {
		level = slog.LevelDebug
	}
	e := &engine{enc: json.NewEncoder(os.Stdout), log: slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))}
	e.emit(out{Ev: "ready", Version: version, Screen: media.ScreenAvailable})
	r := bufio.NewScanner(os.Stdin)
	r.Buffer(make([]byte, 64<<10), 1<<20)
	for r.Scan() {
		var m in
		if err := json.Unmarshal(r.Bytes(), &m); err != nil {
			e.fail("message", err)
			continue
		}
		if err := e.handle(m); err != nil {
			e.fail(m.Op, err)
		}
	}
	// The app closed or crashed. Letting go of the capture and of the connections takes a moment, and nothing in it
	// may keep the engine alive.
	time.AfterFunc(longestEnd, end)
	e.halt("")
	end()
}
