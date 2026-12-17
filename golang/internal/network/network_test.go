package network

import (
	"net/http"
	"testing"
)

func TestNormalizeIP(t *testing.T) {
	if got := NormalizeIP("::ffff:192.168.1.42"); got != "192.168.1.42" {
		t.Fatalf("expected 192.168.1.42, got %q", got)
	}
	if got := NormalizeIP("::1"); got != "127.0.0.1" {
		t.Fatalf("expected 127.0.0.1, got %q", got)
	}
	if got := NormalizeIP("203.0.113.5, 10.0.0.1"); got != "203.0.113.5" {
		t.Fatalf("expected 203.0.113.5, got %q", got)
	}
	if got := NormalizeIP("fe80::1%eth0"); got != "fe80::1" {
		t.Fatalf("expected fe80::1, got %q", got)
	}
}

func TestIsPrivateOrLoopback(t *testing.T) {
	for _, priv := range []string{"127.0.0.1", "192.168.0.15", "10.0.0.8", "172.16.5.4", "100.64.0.1"} {
		if !IsPrivateOrLoopback(priv) {
			t.Fatalf("expected %s to be private/loopback", priv)
		}
	}
	for _, pub := range []string{"8.8.8.8", "1.1.1.1", "172.32.0.1", "192.169.1.1"} {
		if IsPrivateOrLoopback(pub) {
			t.Fatalf("expected %s to be public", pub)
		}
	}
}

func TestIsLocalOrLanHost(t *testing.T) {
	if !IsLocalOrLanHost("localhost:3000") {
		t.Fatal("expected localhost:3000 to be local")
	}
	if !IsLocalOrLanHost("192.168.1.25:3000") {
		t.Fatal("expected LAN IP to be local")
	}
	if IsLocalOrLanHost("beamdrop.example.com") {
		t.Fatal("expected public domain not to be local")
	}
}

func TestGetClientIP(t *testing.T) {
	req, _ := http.NewRequest(http.MethodGet, "http://localhost/", nil)
	req.RemoteAddr = "192.168.1.99:54321"
	req.Header.Set("X-Forwarded-For", "198.51.100.7, 10.0.0.1")

	if got := GetClientIP(req, false); got != "192.168.1.99" {
		t.Fatalf("expected socket IP 192.168.1.99 when trustProxy=false, got %q", got)
	}
	if got := GetClientIP(req, true); got != "198.51.100.7" {
		t.Fatalf("expected forwarded IP 198.51.100.7 when trustProxy=true, got %q", got)
	}
}
