package main

import (
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // alert times are shown in TZ, and the runtime image has no zoneinfo
)

// alertAfterMisses is how many polls in a row a device or port must be down before it alarms,
// so a single lost SNMP packet does not wake anyone.
const alertAfterMisses = 2

// errorClearAfter is how many clean polls in a row close an error alarm. Errors come in bursts,
// so a short pause should not report the port as healthy and then alarm again.
const errorClearAfter = 20

type alertConfig struct {
	DiscordEnabled bool   `json:"discordEnabled"`
	DiscordWebhook string `json:"discordWebhook,omitempty"`
	EmailEnabled   bool   `json:"emailEnabled"`
	SMTPHost       string `json:"smtpHost"`
	SMTPPort       int    `json:"smtpPort"`
	// SMTPSecurity is starttls (usually port 587), tls (465) or none.
	SMTPSecurity string   `json:"smtpSecurity"`
	SMTPUser     string   `json:"smtpUser"`
	SMTPPassword string   `json:"smtpPassword,omitempty"`
	From         string   `json:"from"`
	To           []string `json:"to"`
	// ErrorsPerMinute is how many RX+TX errors per minute a watched port may see before it
	// alarms; 0 turns error alarms off.
	ErrorsPerMinute int `json:"errorsPerMinute"`
	// PausePerMinute is how many received pause frames per minute a watched port may see before
	// it alarms; 0 turns pause alarms off.
	PausePerMinute int `json:"pausePerMinute"`
	// NewPorts sends a notice when a port that has never been up comes up, e.g. a newly
	// connected customer.
	NewPorts bool `json:"newPorts"`
}

func (s *store) loadAlertConfig(ctx context.Context) (alertConfig, error) {
	cfg := alertConfig{SMTPPort: 587, SMTPSecurity: "starttls", To: []string{}, ErrorsPerMinute: 10, PausePerMinute: 6000, NewPorts: true}
	var value []byte
	err := s.db.QueryRowContext(ctx, "SELECT value FROM settings WHERE key='alerts'").Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return cfg, nil
	}
	if err != nil {
		return cfg, err
	}
	plain, err := s.decrypt(value)
	if err != nil {
		return cfg, err
	}
	err = json.Unmarshal([]byte(plain), &cfg)
	if cfg.To == nil {
		cfg.To = []string{}
	}
	return cfg, err
}

func (s *store) saveAlertConfig(ctx context.Context, cfg alertConfig) error {
	encoded, _ := json.Marshal(cfg)
	encrypted, err := s.encrypt(string(encoded))
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, "INSERT INTO settings(key,value) VALUES('alerts',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", encrypted)
	return err
}

func validWebhook(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || !strings.HasPrefix(u.Path, "/api/webhooks/") {
		return false
	}
	switch u.Host {
	case "discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com":
		return true
	}
	return false
}

// validate normalizes the configuration and rejects anything that could not be delivered.
func (c *alertConfig) validate() error {
	c.DiscordWebhook = strings.TrimSpace(c.DiscordWebhook)
	if c.DiscordWebhook != "" && !validWebhook(c.DiscordWebhook) {
		return errors.New("Discord-webhooken ska börja med https://discord.com/api/webhooks/")
	}
	if c.DiscordEnabled && c.DiscordWebhook == "" {
		return errors.New("Ange en Discord-webhook")
	}
	c.SMTPHost = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(c.SMTPHost)), ".")
	if c.SMTPHost != "" && net.ParseIP(c.SMTPHost) == nil && !validHostname(c.SMTPHost) {
		return errors.New("Ogiltig SMTP-server")
	}
	if c.SMTPPort < 1 || c.SMTPPort > 65535 {
		return errors.New("SMTP-porten ska vara 1–65535")
	}
	if c.SMTPSecurity != "starttls" && c.SMTPSecurity != "tls" && c.SMTPSecurity != "none" {
		return errors.New("Välj STARTTLS, TLS eller ingen kryptering")
	}
	c.SMTPUser = strings.TrimSpace(c.SMTPUser)
	if c.SMTPUser != "" && c.SMTPSecurity == "none" {
		return errors.New("Inloggning kräver STARTTLS eller TLS så att lösenordet inte skickas i klartext")
	}
	c.From = strings.TrimSpace(c.From)
	if c.From != "" {
		address, err := mail.ParseAddress(c.From)
		if err != nil {
			return errors.New("Ogiltig avsändaradress")
		}
		c.From = address.Address
	}
	to := []string{}
	for _, raw := range c.To {
		if raw = strings.TrimSpace(raw); raw == "" {
			continue
		}
		address, err := mail.ParseAddress(raw)
		if err != nil {
			return fmt.Errorf("Ogiltig mottagare: %s", raw)
		}
		to = append(to, address.Address)
	}
	c.To = to
	if c.ErrorsPerMinute < 0 || c.ErrorsPerMinute > 1000000 {
		return errors.New("Gränsen för fel per minut ska vara 0–1 000 000")
	}
	if c.PausePerMinute < 0 || c.PausePerMinute > 100000000 {
		return errors.New("Gränsen för RX pause per minut ska vara 0–100 000 000")
	}
	if c.EmailEnabled && (c.SMTPHost == "" || c.From == "" || len(c.To) == 0) {
		return errors.New("E-post kräver SMTP-server, avsändare och minst en mottagare")
	}
	return nil
}

type alertEvent struct {
	Down    bool
	Kind    string // device, port, errors, pause or newport
	Title   string // device name, or "device / port"
	Address string
	Detail  string // what an error or pause alarm saw, e.g. "RX 120 fel/min"
	Since   int64  // when the alarm started
	At      int64
}

type alerter struct {
	store *store
	send  func(context.Context, alertConfig, []alertEvent) error
	wg    sync.WaitGroup

	mu          sync.Mutex
	misses      map[string]int
	clean       map[string]int // clean polls in a row for open alarms that need several to clear
	lastError   string
	lastErrorAt int64
}

func newAlerter(s *store) *alerter {
	return &alerter{store: s, send: sendAlerts, misses: map[string]int{}, clean: map[string]int{}}
}

// status reports the latest delivery failure; it is cleared by the next successful delivery.
func (a *alerter) status() (string, int64) {
	if a == nil {
		return "", 0
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.lastError, a.lastErrorAt
}

func (a *alerter) record(err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if err != nil {
		log.Printf("alert delivery: %v", err)
		a.lastError, a.lastErrorAt = err.Error(), time.Now().Unix()
	} else {
		a.lastError, a.lastErrorAt = "", 0
	}
}

type alertTarget struct {
	key, kind   string
	deviceID    int64
	interfaceID *int64
	title       string
	address     string
	detail      string
	down        bool
	peerID      int64 // the device at the other end of a link port, 0 when none
	skip        bool  // state unknown, e.g. a port on a device that does not answer
	clearAfter  int   // good polls in a row needed to close the alarm; 0 means the first one
}

// evaluate compares current device and port states with the open alarms after a poll cycle and
// sends everything that changed as one message, so a core switch going down is one notification.
func (a *alerter) evaluate(ctx context.Context) {
	var targets []alertTarget
	cfg, err := a.store.loadAlertConfig(ctx)
	if err != nil {
		log.Printf("alerts: %v", err)
		return
	}
	rows, err := a.store.db.QueryContext(ctx, "SELECT id,name,address,status FROM devices WHERE os!='external'")
	if err != nil {
		log.Printf("alerts: %v", err)
		return
	}
	for rows.Next() {
		var t alertTarget
		var status string
		if rows.Scan(&t.deviceID, &t.title, &t.address, &status) == nil {
			t.key, t.kind, t.down, t.skip = fmt.Sprintf("d:%d", t.deviceID), "device", status == "offline", status == "unknown"
			targets = append(targets, t)
		}
	}
	rows.Close()
	// Link ports are always watched; other ports only when someone turned the alert on.
	rows, err = a.store.db.QueryContext(ctx, `SELECT i.id,d.id,d.name,i.name,d.address,d.status,i.status,i.rx_errors,i.tx_errors,i.rx_pause,i.last_sample,
		COALESCE((SELECT p.device_id FROM links l JOIN interfaces p ON p.id = CASE WHEN l.a_interface_id=i.id THEN l.b_interface_id ELSE l.a_interface_id END
			WHERE l.a_interface_id=i.id OR l.b_interface_id=i.id LIMIT 1), 0),
		d.ignore_pause OR EXISTS (SELECT 1 FROM links l JOIN interfaces p ON p.id = CASE WHEN l.a_interface_id=i.id THEN l.b_interface_id ELSE l.a_interface_id END
			JOIN devices pd ON pd.id=p.device_id WHERE (l.a_interface_id=i.id OR l.b_interface_id=i.id) AND pd.ignore_pause=1),
		d.ignore_errors OR EXISTS (SELECT 1 FROM links l JOIN interfaces p ON p.id = CASE WHEN l.a_interface_id=i.id THEN l.b_interface_id ELSE l.a_interface_id END
			JOIN devices pd ON pd.id=p.device_id WHERE (l.a_interface_id=i.id OR l.b_interface_id=i.id) AND pd.ignore_errors=1)
		FROM interfaces i JOIN devices d ON d.id=i.device_id
		WHERE d.os!='external' AND (i.alert=1 OR EXISTS (SELECT 1 FROM links l WHERE l.a_interface_id=i.id OR l.b_interface_id=i.id))`)
	if err != nil {
		log.Printf("alerts: %v", err)
		return
	}
	now := time.Now().Unix()
	for rows.Next() {
		var t alertTarget
		var id int64
		var device, port, deviceStatus, status string
		var rxErr, txErr, rxPause sql.NullFloat64
		var sampled sql.NullInt64
		var ignorePause, ignoreErrors bool
		if rows.Scan(&id, &t.deviceID, &device, &port, &t.address, &deviceStatus, &status, &rxErr, &txErr, &rxPause, &sampled, &t.peerID, &ignorePause, &ignoreErrors) == nil {
			t.key, t.kind, t.interfaceID, t.title = fmt.Sprintf("p:%d", id), "port", &id, device+" / "+port
			t.down, t.skip = status == "down", deviceStatus != "online"
			targets = append(targets, t)
			// The same ports alarm when their error counters climb fast, unless the device or one
			// linked to it ignores errors; an open error alarm then closes quietly.
			if cfg.ErrorsPerMinute > 0 && !ignoreErrors {
				e := t
				e.key, e.kind, e.clearAfter, e.down = fmt.Sprintf("e:%d", id), "errors", errorClearAfter, false
				e.skip = t.skip || !rxErr.Valid || !txErr.Valid || !sampled.Valid || now-sampled.Int64 > 45
				if !e.skip {
					e.down = rxErr.Float64+txErr.Float64 >= float64(cfg.ErrorsPerMinute)
					e.detail = fmt.Sprintf("RX %.0f fel/min, TX %.0f fel/min", rxErr.Float64, txErr.Float64)
				}
				targets = append(targets, e)
			}
			// Many received pause frames mean the neighbour keeps asking this port to stop sending.
			// A device set to ignore pause, or a port linked to one (a server's flag covers the
			// switch port it hangs on), is left out, so an open pause alarm closes quietly. Every
			// link on the port counts, since a port can carry more than one.
			if cfg.PausePerMinute > 0 && !ignorePause {
				e := t
				e.key, e.kind, e.clearAfter, e.down = fmt.Sprintf("x:%d", id), "pause", errorClearAfter, false
				e.skip = t.skip || !rxPause.Valid || !sampled.Valid || now-sampled.Int64 > 45
				if !e.skip {
					e.down = rxPause.Float64 >= float64(cfg.PausePerMinute)
					e.detail = fmt.Sprintf("RX pause %.0f/min", rxPause.Float64)
				}
				targets = append(targets, e)
			}
		}
	}
	rows.Close()
	// During maintenance new alarms are recorded but not sent. One still open when maintenance
	// ends is sent then; one that clears before that closes quietly. A link port is also quiet
	// while the device at its other end is in maintenance, since a reboot takes the link down.
	windows, err := a.store.maintenanceWindows(ctx)
	if err != nil {
		log.Printf("alerts: %v", err)
	}
	inMaintenance := map[int64]bool{}
	mutedDevice := func(id int64) bool {
		quiet, ok := inMaintenance[id]
		if !ok {
			quiet = !maintenanceUntil(windows, time.Unix(now, 0), id).IsZero()
			inMaintenance[id] = quiet
		}
		return quiet
	}
	type openAlarm struct {
		id, started int64
		quiet       bool
	}
	open := map[string]openAlarm{}
	rows, err = a.store.db.QueryContext(ctx, "SELECT id,kind,device_id,interface_id,started_at,quiet FROM alarms WHERE cleared_at IS NULL")
	if err != nil {
		log.Printf("alerts: %v", err)
		return
	}
	for rows.Next() {
		var x openAlarm
		var kind string
		var deviceID, interfaceID sql.NullInt64
		if rows.Scan(&x.id, &kind, &deviceID, &interfaceID, &x.started, &x.quiet) == nil {
			switch kind {
			case "port":
				open[fmt.Sprintf("p:%d", interfaceID.Int64)] = x
			case "errors":
				open[fmt.Sprintf("e:%d", interfaceID.Int64)] = x
			case "pause":
				open[fmt.Sprintf("x:%d", interfaceID.Int64)] = x
			default:
				open[fmt.Sprintf("d:%d", deviceID.Int64)] = x
			}
		}
	}
	rows.Close()

	var events []alertEvent
	// A port up for the first time is a one-off notice, so its alarm opens and closes at once and
	// only shows in the history. The device must answer, or the status is stale.
	type newPort struct {
		id, deviceID          int64
		device, port, address string
	}
	var fresh []newPort
	rows, err = a.store.db.QueryContext(ctx, `SELECT i.id,d.id,d.name,i.name,d.address FROM interfaces i JOIN devices d ON d.id=i.device_id
		WHERE i.status='up' AND i.first_up IS NULL AND d.status='online' AND d.os!='external'`)
	if err != nil {
		log.Printf("alerts: %v", err)
		return
	}
	for rows.Next() {
		var x newPort
		if rows.Scan(&x.id, &x.deviceID, &x.device, &x.port, &x.address) == nil {
			fresh = append(fresh, x)
		}
	}
	rows.Close()
	for _, x := range fresh {
		if _, err := a.store.db.ExecContext(ctx, "UPDATE interfaces SET first_up=? WHERE id=?", now, x.id); err != nil {
			log.Printf("alerts: %v", err)
			continue
		}
		if !cfg.NewPorts {
			continue
		}
		title, muted := x.device+" / "+x.port, mutedDevice(x.deviceID)
		if _, err := a.store.db.ExecContext(ctx, "INSERT INTO alarms(kind,device_id,interface_id,title,started_at,cleared_at,quiet) VALUES('newport',?,?,?,?,?,?)", x.deviceID, x.id, title, now, now, muted); err != nil {
			log.Printf("alerts: %v", err)
			continue
		}
		if !muted {
			events = append(events, alertEvent{Down: true, Kind: "newport", Title: title, Address: x.address, Since: now, At: now})
		}
	}
	watched := map[string]bool{}
	a.mu.Lock()
	for _, t := range targets {
		watched[t.key] = true
		alarm, isOpen := open[t.key]
		muted := mutedDevice(t.deviceID) || (t.peerID != 0 && mutedDevice(t.peerID))
		switch {
		case t.skip:
			delete(a.misses, t.key)
		case t.down:
			delete(a.clean, t.key)
			a.misses[t.key]++
			if isOpen {
				if alarm.quiet && !muted {
					if _, err := a.store.db.ExecContext(ctx, "UPDATE alarms SET quiet=0 WHERE id=?", alarm.id); err != nil {
						log.Printf("alerts: %v", err)
						continue
					}
					events = append(events, alertEvent{Down: true, Kind: t.kind, Title: t.title, Address: t.address, Detail: t.detail, Since: alarm.started, At: now})
				}
				continue
			}
			if a.misses[t.key] < alertAfterMisses {
				continue
			}
			if _, err := a.store.db.ExecContext(ctx, "INSERT INTO alarms(kind,device_id,interface_id,title,started_at,quiet) VALUES(?,?,?,?,?,?)", t.kind, t.deviceID, t.interfaceID, t.title, now, muted); err != nil {
				log.Printf("alerts: %v", err)
				continue
			}
			if !muted {
				events = append(events, alertEvent{Down: true, Kind: t.kind, Title: t.title, Address: t.address, Detail: t.detail, Since: now, At: now})
			}
		default:
			delete(a.misses, t.key)
			if !isOpen {
				delete(a.clean, t.key)
				continue
			}
			if a.clean[t.key]++; a.clean[t.key] < t.clearAfter {
				continue
			}
			delete(a.clean, t.key)
			if _, err := a.store.db.ExecContext(ctx, "UPDATE alarms SET cleared_at=? WHERE id=?", now, alarm.id); err != nil {
				log.Printf("alerts: %v", err)
				continue
			}
			// Nobody heard about a quiet alarm, so its recovery is not news either.
			if alarm.quiet {
				continue
			}
			events = append(events, alertEvent{Kind: t.kind, Title: t.title, Address: t.address, Since: alarm.started, At: now})
		}
	}
	// A port that is no longer watched (link removed, alert turned off) closes quietly.
	for key, alarm := range open {
		if !watched[key] {
			_, _ = a.store.db.ExecContext(ctx, "UPDATE alarms SET cleared_at=? WHERE id=?", now, alarm.id)
		}
	}
	for key := range a.misses {
		if !watched[key] {
			delete(a.misses, key)
		}
	}
	for key := range a.clean {
		if !watched[key] {
			delete(a.clean, key)
		}
	}
	a.mu.Unlock()
	if len(events) == 0 {
		return
	}
	// Deliver in the background so a slow mail server never delays the next poll.
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		cfg, err := a.store.loadAlertConfig(ctx)
		if err == nil {
			err = a.send(ctx, cfg, events)
		}
		a.record(err)
	}()
}

func formatDuration(seconds int64) string {
	d := time.Duration(seconds) * time.Second
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%d s", int(d.Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%d min", int(d.Minutes()))
	case d < 48*time.Hour:
		return fmt.Sprintf("%d h %d min", int(d.Hours()), int(d.Minutes())%60)
	}
	return fmt.Sprintf("%d dygn", int(d.Hours())/24)
}

func (e alertEvent) line() string {
	if e.Kind == "errors" {
		if e.Down {
			return fmt.Sprintf("FEL   %s (%s) %s sedan %s", e.Title, e.Address, e.Detail, time.Unix(e.Since, 0).Format("15:04"))
		}
		return fmt.Sprintf("OK    %s (%s) inga fel efter %s", e.Title, e.Address, formatDuration(e.At-e.Since))
	}
	if e.Kind == "pause" {
		if e.Down {
			return fmt.Sprintf("PAUSE %s (%s) %s sedan %s", e.Title, e.Address, e.Detail, time.Unix(e.Since, 0).Format("15:04"))
		}
		return fmt.Sprintf("OK    %s (%s) normal pause efter %s", e.Title, e.Address, formatDuration(e.At-e.Since))
	}
	if e.Kind == "newport" {
		return fmt.Sprintf("NY    %s (%s) uppe för första gången %s", e.Title, e.Address, time.Unix(e.Since, 0).Format("15:04"))
	}
	if e.Down {
		return fmt.Sprintf("NERE  %s (%s) sedan %s", e.Title, e.Address, time.Unix(e.Since, 0).Format("15:04"))
	}
	return fmt.Sprintf("UPPE  %s (%s) efter %s", e.Title, e.Address, formatDuration(e.At-e.Since))
}

func alertSubject(events []alertEvent) string {
	if len(events) == 1 {
		state := "uppe igen"
		switch {
		case events[0].Kind == "errors" && events[0].Down:
			state = "har många fel"
		case events[0].Kind == "errors":
			state = "utan fel igen"
		case events[0].Kind == "pause" && events[0].Down:
			state = "tar emot många pause-ramar"
		case events[0].Kind == "pause":
			state = "har normal pause igen"
		case events[0].Kind == "newport":
			state = "uppe för första gången"
		case events[0].Down:
			state = "nere"
		}
		return fmt.Sprintf("[Trafficflow] %s %s", events[0].Title, state)
	}
	down := 0
	for _, e := range events {
		if e.Down {
			down++
		}
	}
	return fmt.Sprintf("[Trafficflow] %d larm: %d nya, %d avslutade", len(events), down, len(events)-down)
}

func alertText(events []alertEvent) string {
	lines := make([]string, 0, len(events))
	for _, e := range events {
		lines = append(lines, e.line())
	}
	return strings.Join(lines, "\n")
}

func discordText(events []alertEvent) string {
	lines := make([]string, 0, len(events))
	for _, e := range events {
		if e.Kind == "errors" {
			if e.Down {
				lines = append(lines, fmt.Sprintf("🟠 **FEL** %s `%s` %s sedan %s", e.Title, e.Address, e.Detail, time.Unix(e.Since, 0).Format("15:04")))
			} else {
				lines = append(lines, fmt.Sprintf("🟢 **OK** %s `%s` inga fel efter %s", e.Title, e.Address, formatDuration(e.At-e.Since)))
			}
			continue
		}
		if e.Kind == "pause" {
			if e.Down {
				lines = append(lines, fmt.Sprintf("🟡 **PAUSE** %s `%s` %s sedan %s", e.Title, e.Address, e.Detail, time.Unix(e.Since, 0).Format("15:04")))
			} else {
				lines = append(lines, fmt.Sprintf("🟢 **OK** %s `%s` normal pause efter %s", e.Title, e.Address, formatDuration(e.At-e.Since)))
			}
			continue
		}
		if e.Kind == "newport" {
			lines = append(lines, fmt.Sprintf("🔵 **NY PORT** %s `%s` uppe för första gången %s", e.Title, e.Address, time.Unix(e.Since, 0).Format("15:04")))
			continue
		}
		if e.Down {
			lines = append(lines, fmt.Sprintf("🔴 **NERE** %s `%s` sedan %s", e.Title, e.Address, time.Unix(e.Since, 0).Format("15:04")))
		} else {
			lines = append(lines, fmt.Sprintf("🟢 **UPPE** %s `%s` efter %s", e.Title, e.Address, formatDuration(e.At-e.Since)))
		}
	}
	return strings.Join(lines, "\n")
}

func sendAlerts(ctx context.Context, cfg alertConfig, events []alertEvent) error {
	var errs []error
	if cfg.DiscordEnabled {
		if err := sendDiscord(ctx, cfg.DiscordWebhook, discordText(events)); err != nil {
			errs = append(errs, fmt.Errorf("Discord: %w", err))
		}
	}
	if cfg.EmailEnabled {
		if err := sendEmail(ctx, cfg, alertSubject(events), alertText(events)); err != nil {
			errs = append(errs, fmt.Errorf("E-post: %w", err))
		}
	}
	return errors.Join(errs...)
}

var alertHTTP = &http.Client{Timeout: 10 * time.Second}

func sendDiscord(ctx context.Context, webhook, content string) error {
	if runes := []rune(content); len(runes) > 2000 { // Discord's message limit
		content = string(runes[:1990]) + "\n…"
	}
	body, _ := json.Marshal(map[string]any{"content": content, "allowed_mentions": map[string]any{"parse": []string{}}})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, webhook, strings.NewReader(string(body)))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := alertHTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("webhooken svarade %s", resp.Status)
	}
	return nil
}

func sendEmail(ctx context.Context, cfg alertConfig, subject, body string) error {
	addr := net.JoinHostPort(cfg.SMTPHost, strconv.Itoa(cfg.SMTPPort))
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	var conn net.Conn
	var err error
	if cfg.SMTPSecurity == "tls" {
		conn, err = (&tls.Dialer{NetDialer: dialer, Config: &tls.Config{ServerName: cfg.SMTPHost}}).DialContext(ctx, "tcp", addr)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return err
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	c, err := smtp.NewClient(conn, cfg.SMTPHost)
	if err != nil {
		conn.Close()
		return err
	}
	defer c.Close()
	if cfg.SMTPSecurity == "starttls" {
		if err := c.StartTLS(&tls.Config{ServerName: cfg.SMTPHost}); err != nil {
			return err
		}
	}
	if cfg.SMTPUser != "" {
		if err := c.Auth(smtp.PlainAuth("", cfg.SMTPUser, cfg.SMTPPassword, cfg.SMTPHost)); err != nil {
			return err
		}
	}
	if err := c.Mail(cfg.From); err != nil {
		return err
	}
	for _, to := range cfg.To {
		if err := c.Rcpt(to); err != nil {
			return err
		}
	}
	w, err := c.Data()
	if err != nil {
		return err
	}
	domain := cfg.From[strings.LastIndex(cfg.From, "@")+1:]
	headers := []string{
		"From: " + (&mail.Address{Name: "Trafficflow", Address: cfg.From}).String(),
		"To: " + strings.Join(cfg.To, ", "),
		"Subject: " + mime.QEncoding.Encode("utf-8", subject),
		"Date: " + time.Now().Format(time.RFC1123Z),
		fmt.Sprintf("Message-ID: <%d.trafficflow@%s>", time.Now().UnixNano(), domain),
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: 8bit",
	}
	message := strings.Join(headers, "\r\n") + "\r\n\r\n" + strings.ReplaceAll(body, "\n", "\r\n") + "\r\n"
	if _, err := io.WriteString(w, message); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return c.Quit()
}
