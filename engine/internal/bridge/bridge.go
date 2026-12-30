// SPDX-License-Identifier: AGPL-3.0-only

// Package bridge gives the interface a second way out to the network. On some computers the engine reaches the others
// and the window of the app, which is another program for the firewall, does not. Then the window talks to the engine
// inside the computer, with the protocol browsers already know for this (TURN), and the engine sends and receives in
// its place. Nothing goes through a third computer.
package bridge

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"time"

	"github.com/pion/turn/v5"

	"github.com/wycktor-dev/ghostseat/engine/internal/nat"
)

const (
	realm = "ghostseat"
	// buffer holds a full frame of a heavy stream while the other side is busy.
	buffer = 2 << 20
)

// Access is what the interface needs to use the bridge. It changes every time the engine opens.
type Access struct {
	URL        string `json:"url"`
	Username   string `json:"username"`
	Credential string `json:"credential"`
}

// Bridge is the open bridge.
type Bridge struct {
	Access Access
	server *turn.Server
}

// Open starts the bridge. The STUN servers tell each connection which address the others see.
func Open(stun []string) (*Bridge, error) {
	ip := nat.Outbound()
	if !ip.IsValid() {
		return nil, errors.New("no network")
	}
	// The address of the computer in its own network, and not the loopback: the window ties each connection to a network
	// card, and from there Windows does not reach the loopback.
	return open(ip.String(), stun)
}

func open(ip string, stun []string) (*Bridge, error) {
	conn, err := net.ListenPacket("udp4", net.JoinHostPort(ip, "0"))
	if err != nil {
		return nil, fmt.Errorf("open the bridge: %w", err)
	}
	grow(conn)
	a := Access{URL: "turn:" + conn.LocalAddr().String() + "?transport=udp", Username: rand.Text(), Credential: rand.Text()}
	key := turn.GenerateAuthKey(a.Username, realm, a.Credential)
	server, err := turn.NewServer(turn.ServerConfig{
		Realm: realm,
		// Other computers of the same network reach this port too: without the secret of this run, they get nothing.
		AuthHandler: func(r *turn.RequestAttributes) (string, []byte, bool) {
			return r.Username, key, r.Username == a.Username
		},
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: conn, RelayAddressGenerator: outside{stun}}},
	})
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("open the bridge: %w", err)
	}
	return &Bridge{Access: a, server: server}, nil
}

// Close ends every connection that goes through the bridge.
func (b *Bridge) Close() { _ = b.server.Close() }

// outside opens the sockets that talk to the others, and announces the address the others see.
type outside struct{ stun []string }

func (outside) Validate() error { return nil }

func (o outside) AllocatePacketConn(turn.AllocateListenerConfig) (net.PacketConn, net.Addr, error) {
	conn, err := net.ListenUDP("udp4", nil)
	if err != nil {
		return nil, nil, err
	}
	grow(conn)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	seen, err := nat.Seen(ctx, conn, o.stun)
	if err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	return conn, net.UDPAddrFromAddrPort(seen), nil
}

var errNoTCP = errors.New("only UDP")

func (outside) AllocateListener(turn.AllocateListenerConfig) (net.Listener, net.Addr, error) {
	return nil, nil, errNoTCP
}

func (outside) AllocateConn(turn.AllocateConnConfig) (net.Conn, error) { return nil, errNoTCP }

func grow(c net.PacketConn) {
	if u, ok := c.(*net.UDPConn); ok {
		_ = u.SetReadBuffer(buffer)
		_ = u.SetWriteBuffer(buffer)
	}
}
