package cert

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	"beamdrop/internal/network"
)

// Result contains the loaded or newly generated local self-signed TLS certificate.
type Result struct {
	TLSCert  tls.Certificate
	KeyPath  string
	CertPath string
	SANValue string
}

// EnsureSelfSignedCert generates or reuses a local self-signed TLS certificate with SANs
// for localhost, 127.0.0.1, and all active LAN IPv4 addresses without requiring external OpenSSL.
func EnsureSelfSignedCert(certDir string) (*Result, error) {
	if certDir == "" {
		certDir = filepath.Join(".", ".certs")
	}
	keyPath := filepath.Join(certDir, "key.pem")
	certPath := filepath.Join(certDir, "cert.pem")
	metaPath := filepath.Join(certDir, "san.txt")

	lanAddrs := network.GetLanAddresses()
	sanEntries := []string{"DNS:localhost", "IP:127.0.0.1"}
	ipAddresses := []net.IP{net.ParseIP("127.0.0.1")}
	for _, entry := range lanAddrs {
		sanEntries = append(sanEntries, "IP:"+entry.Address)
		if parsed := net.ParseIP(entry.Address); parsed != nil {
			ipAddresses = append(ipAddresses, parsed)
		}
	}
	sanValue := strings.Join(sanEntries, ",")

	if metaBytes, err := os.ReadFile(metaPath); err == nil && strings.TrimSpace(string(metaBytes)) == sanValue {
		if pair, err := tls.LoadX509KeyPair(certPath, keyPath); err == nil {
			return &Result{
				TLSCert:  pair,
				KeyPath:  keyPath,
				CertPath: certPath,
				SANValue: sanValue,
			}, nil
		}
	}

	if err := os.MkdirAll(certDir, 0o755); err != nil {
		return nil, err
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}

	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serialNumber, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return nil, err
	}

	now := time.Now()
	tmpl := x509.Certificate{
		SerialNumber: serialNumber,
		Subject: pkix.Name{
			CommonName: "BeamDrop Local",
		},
		NotBefore:             now.Add(-1 * time.Hour),
		NotAfter:              now.Add(365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		DNSNames:              []string{"localhost"},
		IPAddresses:           ipAddresses,
	}

	derBytes, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &priv.PublicKey, priv)
	if err != nil {
		return nil, err
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: derBytes})
	keyBytes, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return nil, err
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyBytes})

	if err := os.WriteFile(certPath, certPEM, 0o644); err != nil {
		return nil, err
	}
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return nil, err
	}
	if err := os.WriteFile(metaPath, []byte(sanValue), 0o644); err != nil {
		return nil, err
	}

	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return nil, err
	}

	return &Result{
		TLSCert:  pair,
		KeyPath:  keyPath,
		CertPath: certPath,
		SANValue: sanValue,
	}, nil
}
