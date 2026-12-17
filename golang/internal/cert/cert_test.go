package cert

import (
	"crypto/x509"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestEnsureSelfSignedCert(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".certs")

	first, err := EnsureSelfSignedCert(dir)
	if err != nil {
		t.Fatalf("EnsureSelfSignedCert failed: %v", err)
	}
	for _, p := range []string{first.CertPath, first.KeyPath, filepath.Join(dir, "san.txt")} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("expected %s to exist: %v", p, err)
		}
	}

	leaf, err := x509.ParseCertificate(first.TLSCert.Certificate[0])
	if err != nil {
		t.Fatalf("failed to parse generated leaf cert: %v", err)
	}
	if !slices.Contains(leaf.DNSNames, "localhost") {
		t.Fatalf("expected SAN DNS:localhost, got %v", leaf.DNSNames)
	}

	second, err := EnsureSelfSignedCert(dir)
	if err != nil {
		t.Fatalf("second EnsureSelfSignedCert failed: %v", err)
	}
	if second.SANValue != first.SANValue {
		t.Fatalf("expected identical SANValue on reuse, got %q vs %q", second.SANValue, first.SANValue)
	}
}
