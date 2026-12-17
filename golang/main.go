package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"beamdrop/internal/cert"
	"beamdrop/internal/env"
	"beamdrop/internal/network"
	"beamdrop/internal/server"
)

const version = "1.0.0"

func main() {
	_ = env.LoadOptional(".env", "../.env")

	defaultPort := 3000
	if rawPort := os.Getenv("PORT"); rawPort != "" {
		if parsed, err := strconv.Atoi(rawPort); err == nil && parsed > 0 {
			defaultPort = parsed
		}
	}
	defaultHost := os.Getenv("HOST")
	if defaultHost == "" {
		defaultHost = "0.0.0.0"
	}
	defaultHTTPS := os.Getenv("HTTPS") == "true"

	portFlag := flag.Int("port", defaultPort, "HTTP/HTTPS server port")
	hostFlag := flag.String("host", defaultHost, "Bind host address")
	httpsFlag := flag.Bool("https", defaultHTTPS, "Enable local self-signed HTTPS (.certs/)")
	showVersion := flag.Bool("version", false, "Print version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("beamdrop %s\n", version)
		return
	}

	port := *portFlag
	host := *hostFlag
	trustProxy := os.Getenv("TRUST_PROXY") == "true"

	sslKey := os.Getenv("SSL_KEY")
	sslCert := os.Getenv("SSL_CERT")

	var tlsConfig *tls.Config
	var autoCertPath string
	if sslKey != "" && sslCert != "" {
		pair, err := tls.LoadX509KeyPair(sslCert, sslKey)
		if err != nil {
			log.Fatalf("Failed to load SSL_CERT/SSL_KEY: %v", err)
		}
		tlsConfig = &tls.Config{
			Certificates: []tls.Certificate{pair},
			MinVersion:   tls.VersionTLS12,
		}
	} else if *httpsFlag {
		res, err := cert.EnsureSelfSignedCert(".certs")
		if err != nil {
			log.Fatalf("Failed to generate local HTTPS certificate: %v", err)
		}
		autoCertPath = res.CertPath
		tlsConfig = &tls.Config{
			Certificates: []tls.Certificate{res.TLSCert},
			MinVersion:   tls.VersionTLS12,
		}
	}

	app := server.New(server.Options{
		Port:       port,
		TrustProxy: trustProxy,
		UseTLS:     tlsConfig != nil,
	})
	defer app.Hub.Close()

	addr := net.JoinHostPort(host, strconv.Itoa(port))
	httpServer := &http.Server{
		Addr:              addr,
		Handler:           app.Handler,
		TLSConfig:         tlsConfig,
		ReadHeaderTimeout: 10 * time.Second,
	}

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("Failed to listen on %s: %v", addr, err)
	}

	scheme := "http"
	if tlsConfig != nil {
		scheme = "https"
	}

	fmt.Printf("\n  BeamDrop P2P File Share (Go single-binary) running at:\n")
	fmt.Printf("  • Local:   %s://localhost:%d\n", scheme, port)
	for _, entry := range network.GetLanAddresses() {
		fmt.Printf("  • Wi-Fi:   %s://%s:%d (%s)\n", scheme, entry.Address, port, entry.Interface)
	}
	if autoCertPath != "" {
		fmt.Printf("\n  • Local self-signed HTTPS active (%s).\n", autoCertPath)
		fmt.Printf("    Accept the browser security prompt once on your phone to unlock WebCrypto E2EE, Camera QR & PWA.\n")
	}
	fmt.Println()

	errCh := make(chan error, 1)
	go func() {
		if tlsConfig != nil {
			errCh <- httpServer.ServeTLS(ln, "", "")
		} else {
			errCh <- httpServer.Serve(ln)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case <-sigCh:
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(ctx)
		app.Hub.Close()
	case err := <-errCh:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("Server error: %v", err)
		}
	}
}
