// SPDX-License-Identifier: AGPL-3.0-only

package main

import "time"

const (
	// enough is the share of the frames below which a stream is falling short, the same as in web/js/strain.mjs.
	enough = 0.85
	// shortFor is how many seconds in a row before it goes to the log, and againAfter the wait to say it again.
	shortFor   = 5
	againAfter = time.Minute
)

// shortfall tells whether frames went missing in the capture or in the encoder, for the log of a computer that nobody who
// develops this has.
type shortfall struct {
	captured uint64
	last     time.Time
	told     time.Time
	seconds  int
	in, out  float64
}

// add gets one reading per second: the frames captured since the start, and the ones encoded per second. When it is worth
// a line in the log, ok is true and the averages of the bad while come along. A negative fps is a version that is off.
func (s *shortfall) add(now time.Time, captured uint64, fps, want float64) (in, out float64, ok bool) {
	dt := now.Sub(s.last).Seconds()
	// It starts over after a change of source or quality, which counts from zero.
	fresh := s.last.IsZero() || captured < s.captured || dt <= 0
	rate := 0.0
	if !fresh {
		rate = float64(captured-s.captured) / dt
	}
	s.last, s.captured = now, captured
	if fresh || fps < 0 || fps >= enough*want {
		s.seconds, s.in, s.out = 0, 0, 0
		return 0, 0, false
	}
	s.seconds++
	s.in, s.out = s.in+rate, s.out+fps
	if s.seconds < shortFor {
		return 0, 0, false
	}
	in, out = s.in/float64(s.seconds), s.out/float64(s.seconds)
	s.seconds, s.in, s.out = 0, 0, 0
	if !s.told.IsZero() && now.Sub(s.told) < againAfter {
		return 0, 0, false
	}
	s.told = now
	return in, out, true
}

// due measures how many frames per second there were to encode. On Windows a game at 40 FPS, or a still screen, gives fewer
// than the pace of the stream, and nothing is missing.
type due struct {
	frames uint64
	at     time.Time
}

// rate is zero when it is always the pace of the stream, or right after a change.
func (d *due) rate(now time.Time, screen interface{ Due() (uint64, bool) }) float64 {
	frames, ok := screen.Due()
	was, at := d.frames, d.at
	d.frames, d.at = frames, now
	if !ok || at.IsZero() || frames <= was {
		return 0
	}
	return float64(frames-was) / now.Sub(at).Seconds()
}
