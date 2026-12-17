package network

import (
	"fmt"
	"net"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var (
	virtualIfaceRe = regexp.MustCompile(`(?i)^(docker\d*|veth|br-|virbr|vboxnet|vmnet|cni|flannel|kube|utun|tun|tap)`)
	wifiIfaceRe    = regexp.MustCompile(`(?i)^(wlan|wlp|wlx|wi-?fi|en\d|eth)`)
)

// LanAddress represents a physical non-internal IPv4 interface on the host.
type LanAddress struct {
	Interface string `json:"interface"`
	Address   string `json:"address"`
	Netmask   string `json:"netmask"`
	CIDR      string `json:"cidr"`
}

// NormalizeIP normalizes raw socket or forwarded IP addresses to canonical strings.
func NormalizeIP(rawIP string) string {
	if strings.TrimSpace(rawIP) == "" {
		return "127.0.0.1"
	}
	ip := strings.TrimSpace(strings.Split(rawIP, ",")[0])
	if host, _, err := net.SplitHostPort(ip); err == nil {
		ip = host
	}
	ip = strings.TrimPrefix(ip, "[")
	ip = strings.TrimSuffix(ip, "]")
	if strings.HasPrefix(ip, "::ffff:") {
		ip = ip[7:]
	}
	if ip == "::1" {
		return "127.0.0.1"
	}
	if zoneIdx := strings.IndexByte(ip, '%'); zoneIdx != -1 {
		ip = ip[:zoneIdx]
	}
	if ip == "" {
		return "127.0.0.1"
	}
	return ip
}

// IsPrivateOrLoopback checks whether an IP address is loopback or RFC1918/CGNAT private LAN.
func IsPrivateOrLoopback(ip string) bool {
	if ip == "" || ip == "127.0.0.1" || ip == "::1" {
		return true
	}
	lower := strings.ToLower(ip)
	if strings.HasPrefix(lower, "fe80:") || strings.HasPrefix(lower, "fc") || strings.HasPrefix(lower, "fd") {
		return true
	}

	parts := strings.Split(ip, ".")
	if len(parts) != 4 {
		return false
	}
	var nums [4]int
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || n > 255 {
			return false
		}
		nums[i] = n
	}
	a, b := nums[0], nums[1]
	if a == 10 || a == 127 {
		return true
	}
	if a == 169 && b == 254 {
		return true
	}
	if a == 172 && b >= 16 && b <= 31 {
		return true
	}
	if a == 192 && b == 168 {
		return true
	}
	if a == 100 && b >= 64 && b <= 127 {
		return true
	}
	return false
}

// GetLanAddresses discovers physical non-internal IPv4 addresses for local Wi-Fi sharing.
func GetLanAddresses() []LanAddress {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}

	var out []LanAddress
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if virtualIfaceRe.MatchString(iface.Name) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok || ipNet.IP == nil {
				continue
			}
			v4 := ipNet.IP.To4()
			if v4 == nil || v4.IsLoopback() {
				continue
			}
			ipStr := v4.String()
			if strings.HasPrefix(ipStr, "169.254.") {
				continue
			}
			ones, _ := ipNet.Mask.Size()
			maskIP := net.IP(ipNet.Mask).To4()
			maskStr := "255.255.255.0"
			if maskIP != nil {
				maskStr = maskIP.String()
			}
			out = append(out, LanAddress{
				Interface: iface.Name,
				Address:   ipStr,
				Netmask:   maskStr,
				CIDR:      fmt.Sprintf("%s/%d", ipStr, ones),
			})
		}
	}

	sort.Slice(out, func(i, j int) bool {
		ifaceScore := func(name string) int {
			if wifiIfaceRe.MatchString(name) {
				return 0
			}
			return 1
		}
		ipScore := func(ip string) int {
			switch {
			case strings.HasPrefix(ip, "192.168."):
				return 0
			case strings.HasPrefix(ip, "10."):
				return 1
			case strings.HasPrefix(ip, "172."):
				return 2
			default:
				return 3
			}
		}
		si, sj := ifaceScore(out[i].Interface), ifaceScore(out[j].Interface)
		if si != sj {
			return si < sj
		}
		return ipScore(out[i].Address) < ipScore(out[j].Address)
	})

	return out
}

// IsLocalOrLanHost determines if a Host header points to localhost or a local LAN IP.
func IsLocalOrLanHost(hostHeader string) bool {
	raw := strings.TrimSpace(hostHeader)
	if raw == "" {
		return true
	}
	host := raw
	if strings.HasPrefix(raw, "[") {
		if end := strings.IndexByte(raw, ']'); end != -1 {
			host = raw[1:end]
		}
	} else if h, _, err := net.SplitHostPort(raw); err == nil {
		host = h
	} else if idx := strings.IndexByte(raw, ':'); idx != -1 {
		host = raw[:idx]
	}
	lower := strings.ToLower(host)
	if lower == "localhost" || strings.HasSuffix(lower, ".local") {
		return true
	}
	return IsPrivateOrLoopback(lower)
}

// GetClientIP extracts the client IP respecting TrustProxy when behind a reverse proxy.
func GetClientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if forwarded := r.Header.Get("X-Forwarded-For"); forwarded != "" {
			return NormalizeIP(forwarded)
		}
		if realIP := r.Header.Get("X-Real-IP"); realIP != "" {
			return NormalizeIP(realIP)
		}
	}
	return NormalizeIP(r.RemoteAddr)
}
