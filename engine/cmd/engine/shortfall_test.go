// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"math"
	"testing"
	"time"
)

func TestShortfall(t *testing.T) {
	now, captured := time.Unix(1000, 0), uint64(0)
	var s shortfall
	run := func(seconds int, in uint64, fps float64) (told int, lastIn, lastOut float64) {
		for range seconds {
			now, captured = now.Add(time.Second), captured+in
			if a, b, ok := s.add(now, captured, fps, 60.0); ok {
				told, lastIn, lastOut = told+1, a, b
			}
		}
		return told, lastIn, lastOut
	}
	if n, _, _ := run(60, 60, 59); n != 0 {
		t.Fatal("a stream that is fine")
	}
	if n, _, _ := run(4, 20, 20); n != 0 {
		t.Fatal("a short one")
	}
	run(3, 60, 60.0)
	n, in, out := run(30, 58, 31)
	if n != 1 || math.Abs(in-58) > 1 || math.Abs(out-31) > 1 {
		t.Fatalf("the encoder falls behind: %d times, %.0f and %.0f", n, in, out)
	}
	if n, _, _ := run(60, 58, 31); n != 1 {
		t.Fatalf("it goes on: %d", n)
	}
	now = now.Add(2 * againAfter)
	if n, _, _ := run(60, 21, -1); n != 0 {
		t.Fatal("nobody is getting the main version")
	}
	captured = 0
	if n, _, _ := run(1, 0, 10); n != 0 {
		t.Fatal("after a change of source")
	}
}
