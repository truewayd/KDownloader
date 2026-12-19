package lantransfer

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const (
	discoveryProtocol = "truedown-transfer/1"
	discoveryBytes    = 256
)

type receiverPorts struct {
	transfer  uint16
	discovery uint16
}

var availableReceiverPorts = [...]receiverPorts{
	{transfer: 15152, discovery: 15153},
	{transfer: 18152, discovery: 18153},
}

type deviceIdentity struct {
	id          string
	certificate tls.Certificate
}

func randomID(size int) (string, error) {
	data := make([]byte, size)
	_, err := rand.Read(data)
	return hex.EncodeToString(data), err
}

func validID(value string, size int) bool {
	if len(value) != size*2 || value != strings.ToLower(value) {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func certificateID(raw []byte) string {
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:])
}

func PeerID(r *http.Request) string {
	if r.TLS == nil || len(r.TLS.PeerCertificates) != 1 {
		return ""
	}
	return certificateID(r.TLS.PeerCertificates[0].Raw)
}

func loadIdentity(path string) (deviceIdentity, error) {
	var stored struct {
		Certificate []byte `json:"certificate"`
		Key         []byte `json:"key"`
	}
	err := readJSON(path, 4096, &stored)
	if os.IsNotExist(err) {
		public, key, keyErr := ed25519.GenerateKey(rand.Reader)
		if keyErr != nil {
			return deviceIdentity{}, keyErr
		}
		now := time.Now()
		template := &x509.Certificate{
			SerialNumber: big.NewInt(1), NotBefore: now.Add(-24 * time.Hour), NotAfter: now.AddDate(20, 0, 0),
			KeyUsage:    x509.KeyUsageDigitalSignature,
			ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		}
		stored.Certificate, err = x509.CreateCertificate(rand.Reader, template, template, public, key)
		if err != nil {
			return deviceIdentity{}, err
		}
		stored.Key = key
		err = writeJSON(path, stored)
	}
	if err != nil {
		return deviceIdentity{}, err
	}
	cert, err := x509.ParseCertificate(stored.Certificate)
	if err != nil || len(stored.Key) != ed25519.PrivateKeySize {
		return deviceIdentity{}, errors.New("invalid LAN device identity")
	}
	key := ed25519.NewKeyFromSeed(stored.Key[:ed25519.SeedSize])
	public, ok := cert.PublicKey.(ed25519.PublicKey)
	if !ok || !bytes.Equal(key.Public().(ed25519.PublicKey), public) {
		return deviceIdentity{}, errors.New("LAN device identity key does not match certificate")
	}
	return deviceIdentity{
		id:          certificateID(stored.Certificate),
		certificate: tls.Certificate{Certificate: [][]byte{stored.Certificate}, PrivateKey: key, Leaf: cert},
	}, nil
}

func verifyPeer(connection tls.ConnectionState, expected string) error {
	if expected == "" || len(connection.PeerCertificates) != 1 {
		return errors.New("LAN peer is not paired")
	}
	cert := connection.PeerCertificates[0]
	now := time.Now()
	if certificateID(cert.Raw) != expected || now.Before(cert.NotBefore) || now.After(cert.NotAfter) {
		return errors.New("LAN peer certificate does not match pairing")
	}
	return nil
}

func privateIPv4(value string) netip.Addr {
	ip, err := netip.ParseAddr(value)
	if err != nil || !ip.Is4() || !(ip.IsPrivate() || ip.IsLinkLocalUnicast()) {
		return netip.Addr{}
	}
	return ip
}

func localNetworks() []netip.Prefix {
	addresses, _ := net.InterfaceAddrs()
	var result []netip.Prefix
	for _, address := range addresses {
		prefix, err := netip.ParsePrefix(address.String())
		if err == nil && prefix.Bits() >= 8 && privateIPv4(prefix.Addr().String()).IsValid() {
			result = append(result, prefix)
		}
	}
	return result
}

func onLAN(value string, networks []netip.Prefix) bool {
	ip := privateIPv4(value)
	if !ip.IsValid() {
		return false
	}
	connected := false
	for _, prefix := range networks {
		if prefix.Addr() == ip {
			return false
		}
		connected = connected || prefix.Contains(ip)
	}
	return connected
}

type receiver struct {
	server   *http.Server
	udp      *net.UDPConn
	listener net.Listener
	ports    receiverPorts
}

func (r *receiver) close() {
	_ = r.udp.Close()
	_ = r.server.Close()
	_ = r.listener.Close()
}

func openReceiverSockets(candidates []receiverPorts) (net.Listener, *net.UDPConn, receiverPorts, error) {
	for _, ports := range candidates {
		tcp, err := net.Listen("tcp4", fmt.Sprintf(":%d", ports.transfer))
		if err != nil {
			continue
		}
		udp, err := net.ListenUDP("udp4", &net.UDPAddr{Port: int(ports.discovery)})
		if err == nil {
			return tcp, udp, ports, nil
		}
		_ = tcp.Close()
	}
	return nil, nil, receiverPorts{}, ErrReceivePortsUnavailable
}

func (s *Service) startReceiver() (*receiver, error) {
	listener, udp, ports, err := openReceiverSockets(availableReceiverPorts[:])
	if err != nil {
		return nil, err
	}
	server := &http.Server{
		Handler:           http.HandlerFunc(s.receive),
		ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 7 * time.Second,
		WriteTimeout: 7 * time.Second, IdleTimeout: 3 * time.Second, MaxHeaderBytes: 4096,
	}
	server.SetKeepAlivesEnabled(false)
	config := &tls.Config{
		MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{s.identity.certificate},
		ClientAuth: tls.RequireAnyClientCert, SessionTicketsDisabled: true,
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			ip, _, err := net.SplitHostPort(hello.Conn.RemoteAddr().String())
			if err != nil || !onLAN(ip, localNetworks()) {
				return nil, errors.New("LAN peer is outside the local network")
			}
			return nil, nil
		},
		VerifyConnection: func(connection tls.ConnectionState) error {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.settings.Mode != ModeReceive {
				return errors.New("LAN receiver is disabled")
			}
			return verifyPeer(connection, s.settings.PeerID)
		},
	}
	go func() { _ = server.Serve(tls.NewListener(listener, config)) }()
	go s.advertise(udp, ports.transfer)
	return &receiver{server: server, udp: udp, listener: listener, ports: ports}, nil
}

func (s *Service) receive(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != ImportPath || r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || !onLAN(ip, localNetworks()) {
		http.Error(w, "LAN peer is outside the local network", http.StatusForbidden)
		return
	}
	// Read a bounded complete body before holding the settings lock.
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxPayload))
	if err != nil {
		http.Error(w, "invalid LAN assignment body", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.settings.Mode != ModeReceive || r.TLS == nil || verifyPeer(*r.TLS, s.settings.PeerID) != nil {
		http.Error(w, "LAN peer is not paired", http.StatusForbidden)
		return
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	r.ContentLength = int64(len(data))
	s.handler.ServeHTTP(w, r)
}

type Peer struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Address string `json:"address"`
	Port    uint16 `json:"port"`
}

type discoveryReply struct {
	Protocol string `json:"protocol"`
	Query    string `json:"query"`
	ID       string `json:"id"`
	Name     string `json:"name"`
	Port     uint16 `json:"port"`
}

func discoveryTransferPort(source, advertised uint16) uint16 {
	primary := availableReceiverPorts[0]
	if source == primary.discovery && advertised == 0 {
		return primary.transfer
	}
	for _, ports := range availableReceiverPorts {
		if source == ports.discovery && advertised == ports.transfer {
			return ports.transfer
		}
	}
	return 0
}

func (s *Service) advertise(conn *net.UDPConn, transferPort uint16) {
	name, _ := os.Hostname()
	name = strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsNumber(r) || strings.ContainsRune(" .-_", r) {
			return r
		}
		return -1
	}, name)
	if len(name) > 48 {
		name = string([]byte(name)[:48])
	}
	var networks []netip.Prefix
	var refreshed time.Time
	buffer := make([]byte, discoveryBytes+1)
	for {
		count, addr, err := conn.ReadFromUDPAddrPort(buffer)
		if err != nil {
			return
		}
		if count != discoveryBytes || !addr.Addr().Is4() {
			continue
		}
		protocol, query, ok := strings.Cut(strings.TrimSpace(string(buffer[:count])), " ")
		if !ok || protocol != discoveryProtocol || !validID(query, 16) {
			continue
		}
		if time.Since(refreshed) > 5*time.Second {
			networks, refreshed = localNetworks(), time.Now()
		}
		if !onLAN(addr.Addr().String(), networks) {
			continue
		}
		data, err := json.Marshal(discoveryReply{Protocol: discoveryProtocol, Query: query, ID: s.identity.id, Name: name, Port: transferPort})
		if err == nil && len(data) <= discoveryBytes {
			_, _ = conn.WriteToUDPAddrPort(data, addr)
		}
	}
}

func (s *Service) Discover(ctx context.Context) ([]Peer, error) {
	return s.discover(ctx, "")
}

func (s *Service) discover(ctx context.Context, target string) ([]Peer, error) {
	peers := []Peer{}
	networks := localNetworks()
	if len(networks) == 0 {
		return peers, nil
	}
	query, err := randomID(16)
	if err != nil {
		return nil, err
	}
	conn, err := net.ListenUDP("udp4", nil)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	_ = conn.SetDeadline(time.Now().Add(850 * time.Millisecond))
	packet := fmt.Appendf(nil, "%-*s", discoveryBytes, discoveryProtocol+" "+query)
	sent := false
	for _, prefix := range networks {
		broadcast := prefix.Masked().Addr().As4()
		for bit := prefix.Bits(); bit < 32; bit++ {
			broadcast[bit/8] |= 1 << (7 - bit%8)
		}
		for _, ports := range availableReceiverPorts {
			_, err := conn.WriteToUDPAddrPort(packet, netip.AddrPortFrom(netip.AddrFrom4(broadcast), ports.discovery))
			sent = sent || err == nil
		}
	}
	if !sent {
		return nil, errors.New("could not send LAN discovery")
	}
	seen := make(map[Peer]bool)
	buffer := make([]byte, discoveryBytes+1)
	for len(peers) < 32 {
		count, address, err := conn.ReadFromUDPAddrPort(buffer)
		if err != nil {
			break
		}
		var reply discoveryReply
		if count > discoveryBytes || !onLAN(address.Addr().String(), networks) ||
			json.Unmarshal(buffer[:count], &reply) != nil || reply.Protocol != discoveryProtocol || reply.Query != query ||
			!validID(reply.ID, sha256.Size) || reply.ID == s.identity.id || len(reply.Name) > 64 {
			continue
		}
		port := discoveryTransferPort(address.Port(), reply.Port)
		if port == 0 {
			continue
		}
		peer := Peer{ID: reply.ID, Name: reply.Name, Address: address.Addr().String(), Port: port}
		if target != "" && peer.ID == target {
			return []Peer{peer}, nil
		}
		if target == "" && !seen[peer] {
			seen[peer] = true
			peers = append(peers, peer)
		}
	}
	return peers, nil
}

func (s *Service) deliver(ctx context.Context, settings Settings, entry job) (string, string) {
	address := settings.Address
	ports := []uint16{availableReceiverPorts[0].transfer, availableReceiverPorts[1].transfer}
	if address == "" {
		peers, err := s.discover(ctx, settings.PeerID)
		if err != nil || len(peers) == 0 {
			return "pending", "offline"
		}
		address = peers[0].Address
		ports = []uint16{peers[0].Port}
	}
	if !onLAN(address, localNetworks()) {
		return "pending", "offline"
	}
	return s.deliverToPorts(ctx, address, settings.PeerID, entry, ports)
}

func (s *Service) deliverToPorts(ctx context.Context, address, peerID string, entry job, ports []uint16) (string, string) {
	for _, port := range ports {
		target := net.JoinHostPort(address, strconv.Itoa(int(port)))
		state, reason := s.deliverHTTPS(ctx, target, peerID, entry)
		if reason != "connection" || ctx.Err() != nil {
			return state, reason
		}
	}
	return "pending", "connection"
}

func (s *Service) deliverHTTPS(ctx context.Context, target, peerID string, entry job) (string, string) {
	transport := &http.Transport{
		DisableKeepAlives:      true,
		MaxResponseHeaderBytes: 4096,
		DialContext:            (&net.Dialer{Timeout: 1500 * time.Millisecond}).DialContext,
		TLSHandshakeTimeout:    2 * time.Second,
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{s.identity.certificate},
			// The device fingerprint exchanged out of band is the trust anchor.
			InsecureSkipVerify: true,
			VerifyConnection: func(connection tls.ConnectionState) error {
				return verifyPeer(connection, peerID)
			},
		},
	}
	client := &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://"+target+ImportPath, bytes.NewReader(entry.Payload))
	if err != nil {
		return "pending", "connection"
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := client.Do(req)
	if err != nil {
		return "pending", "connection"
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusBadRequest, http.StatusConflict, http.StatusRequestEntityTooLarge:
		return "rejected", "rejected"
	case http.StatusOK:
		body, err := io.ReadAll(io.LimitReader(response.Body, 1025))
		var receipt Receipt
		if err == nil && len(body) <= 1024 && json.Unmarshal(body, &receipt) == nil && receipt.ID == entry.ID && receipt.Accepted {
			return "received", ""
		}
		return "pending", "receipt"
	default:
		return "pending", "receiver"
	}
}
