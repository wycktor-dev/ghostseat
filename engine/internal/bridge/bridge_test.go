// SPDX-License-Identifier: AGPL-3.0-only

package bridge

import (
	"net"
	"testing"
	"time"

	"github.com/pion/stun/v4"
	"github.com/pion/turn/v5"
)

// stunServer answers with the address it sees.
func stunServer(t *testing.T) string {
	t.Helper()
	c, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := c.ReadFrom(buf)
			if err != nil {
				return
			}
			m := &stun.Message{Raw: append([]byte(nil), buf[:n]...)}
			if m.Decode() != nil {
				continue
			}
			a := from.(*net.UDPAddr)
			if out, err := stun.Build(m, stun.BindingSuccess, &stun.XORMappedAddress{IP: a.IP, Port: a.Port}); err == nil {
				_, _ = c.WriteTo(out.Raw, from)
			}
		}
	}()
	return "stun:" + c.LocalAddr().String()
}

func client(t *testing.T, a Access, credential string) *turn.Client {
	t.Helper()
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := a.URL[len("turn:") : len(a.URL)-len("?transport=udp")]
	c, err := turn.NewClient(&turn.ClientConfig{TURNServerAddr: addr, Conn: conn, Username: a.Username, Password: credential})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Listen(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close(); _ = conn.Close() })
	return c
}

func TestBothWays(t *testing.T) {
	b, err := open("127.0.0.1", []string{"stun:127.0.0.1:1", stunServer(t)})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	out, err := client(t, b.Access, b.Access.Credential).Allocate()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = out.Close() }()
	other, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Close() }()
	if _, err := out.WriteTo([]byte("hi"), other.LocalAddr()); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 100)
	_ = other.SetReadDeadline(time.Now().Add(3 * time.Second))
	n, from, err := other.ReadFrom(buf)
	if err != nil || string(buf[:n]) != "hi" {
		t.Fatalf("on the way out: %q %v", buf[:n], err)
	}
	if from.String() != out.LocalAddr().String() {
		t.Fatalf("announced %v, but the other side saw %v", out.LocalAddr(), from)
	}
	if _, err := other.WriteTo([]byte("back"), from); err != nil {
		t.Fatal(err)
	}
	_ = out.SetReadDeadline(time.Now().Add(3 * time.Second))
	if n, _, err = out.ReadFrom(buf); err != nil || string(buf[:n]) != "back" {
		t.Fatalf("on the way back: %q %v", buf[:n], err)
	}
}

func TestOnlyWithTheSecret(t *testing.T) {
	b, err := open("127.0.0.1", []string{stunServer(t)})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if out, err := client(t, b.Access, "guess").Allocate(); err == nil {
		_ = out.Close()
		t.Fatal("it opened without the secret")
	}
}
