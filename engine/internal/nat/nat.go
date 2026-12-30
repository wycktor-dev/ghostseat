// SPDX-License-Identifier: AGPL-3.0-only

// Package nat finds out how this computer's network treats direct connections. The answer is only the kind of
// network: the addresses never leave this package.
package nat

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
	"time"

	"github.com/pion/stun/v4"
)

// Kind is how the network behaves.
type Kind string

const (
	// Open: the public address is the computer's own.
	Open Kind = "open"
	// Fixed: the same public port for every destination. Connects with almost everyone.
	Fixed Kind = "fixed"
	// Varying: one port per destination (CGNAT, 4G, some companies). Connects directly only with an open or fixed
	// network.
	Varying Kind = "varying"
	// Blocked: no answer at all.
	Blocked Kind = "blocked"
	// Unknown: only one server answered, there is nothing to compare.
	Unknown Kind = "unsure"
)

// Report is the result.
type Report struct {
	IPv4 Kind `json:"ipv4"`
	IPv6 bool `json:"ipv6"`
	// CGNAT: the provider shares one address among many customers (there is a range reserved for that).
	CGNAT bool `json:"cgnat"`
	// Servers is how long each server took to answer, in ms (-1: no answer).
	Servers map[string]int `json:"servers"`
}

// Classify compares what two servers saw from the same socket.
func Classify(local netip.AddrPort, seen []netip.AddrPort) Kind {
	switch {
	case len(seen) == 0:
		return Blocked
	case seen[0] == local:
		return Open
	case len(seen) == 1:
		return Unknown
	}
	for _, s := range seen[1:] {
		if s != seen[0] {
			return Varying
		}
	}
	return Fixed
}

// Check asks each STUN server ("stun:name:port") which address it sees.
func Check(ctx context.Context, servers []string) Report {
	r := Report{Servers: map[string]int{}}
	var seen []netip.AddrPort
	var local netip.AddrPort
	// The same socket for all: the comparison is what reveals the kind of network.
	if c, err := net.ListenUDP("udp4", nil); err == nil {
		defer func() { _ = c.Close() }()
		local = c.LocalAddr().(*net.UDPAddr).AddrPort()
		if ip := outbound("udp4", "192.0.2.1:9"); ip.IsValid() {
			local = netip.AddrPortFrom(ip, local.Port())
			r.CGNAT = netip.MustParsePrefix("100.64.0.0/10").Contains(ip)
		}
		for _, s := range servers {
			t := time.Now()
			a, err := ask(ctx, c, "udp4", s)
			if err != nil {
				r.Servers[s] = -1
				continue
			}
			r.Servers[s] = int(time.Since(t).Milliseconds())
			seen = append(seen, a)
		}
	}
	r.IPv4 = Classify(local, seen)
	if c, err := net.ListenUDP("udp6", nil); err == nil {
		defer func() { _ = c.Close() }()
		for _, s := range servers {
			if _, err := ask(ctx, c, "udp6", s); err == nil {
				r.IPv6 = true
				break
			}
		}
	}
	return r
}

// outbound is the local address the system would use to go out. Nothing is sent.
func outbound(network, to string) netip.Addr {
	c, err := net.Dial(network, to)
	if err != nil {
		return netip.Addr{}
	}
	defer func() { _ = c.Close() }()
	return c.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap()
}

// Outbound is the address of this computer in the network it uses to go out. Invalid without a network.
func Outbound() netip.Addr { return outbound("udp4", "192.0.2.1:9") }

// Seen asks which address the others see for this socket. The first server that answers is enough. It leaves the socket
// ready to be used.
func Seen(ctx context.Context, c *net.UDPConn, servers []string) (netip.AddrPort, error) {
	err := errors.New("no server to ask")
	for _, s := range servers {
		var a netip.AddrPort
		if a, err = ask(ctx, c, "udp4", s); err == nil {
			return a, c.SetReadDeadline(time.Time{})
		}
	}
	return netip.AddrPort{}, err
}

func ask(ctx context.Context, c *net.UDPConn, network, server string) (netip.AddrPort, error) {
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	host, port, err := net.SplitHostPort(strings.TrimPrefix(server, "stun:"))
	if err != nil {
		return netip.AddrPort{}, err
	}
	family := map[string]string{"udp4": "ip4", "udp6": "ip6"}[network]
	ips, err := net.DefaultResolver.LookupNetIP(ctx, family, host)
	if err != nil || len(ips) == 0 {
		return netip.AddrPort{}, errors.Join(errors.New("no address"), err)
	}
	p, err := net.DefaultResolver.LookupPort(ctx, "udp", port)
	if err != nil {
		return netip.AddrPort{}, err
	}
	to := net.UDPAddrFromAddrPort(netip.AddrPortFrom(ips[0].Unmap(), uint16(p)))
	req := stun.MustBuild(stun.TransactionID, stun.BindingRequest)
	buf := make([]byte, 1500)
	deadline, _ := ctx.Deadline()
	for time.Now().Before(deadline) {
		if _, err := c.WriteToUDP(req.Raw, to); err != nil {
			return netip.AddrPort{}, err
		}
		_ = c.SetReadDeadline(time.Now().Add(400 * time.Millisecond))
		for {
			n, _, err := c.ReadFromUDP(buf)
			if err != nil {
				break
			}
			m := &stun.Message{Raw: append([]byte(nil), buf[:n]...)}
			if m.Decode() != nil || m.TransactionID != req.TransactionID {
				continue
			}
			var x stun.XORMappedAddress
			if err := x.GetFrom(m); err != nil {
				return netip.AddrPort{}, err
			}
			ip, _ := netip.AddrFromSlice(x.IP)
			return netip.AddrPortFrom(ip.Unmap(), uint16(x.Port)), nil
		}
	}
	return netip.AddrPort{}, errors.New("no answer")
}
