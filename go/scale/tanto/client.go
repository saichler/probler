/*
© 2025 Sharon Aicler (saichler@gmail.com)

Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
You may obtain a copy of the License at:

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package main

import (
	"bytes"
	"crypto/rand"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"strconv"
	"sync"
	"time"
)

// errLog, when TANTO_ERRLOG names a file, gets one line per failed HTTP call:
// when it started, how long it took, whether it rode a reused connection (and
// how long that connection sat idle), and when the request was written.
var (
	errLogMu sync.Mutex
	errLog   *os.File
)

func init() {
	if p := os.Getenv("TANTO_ERRLOG"); p != "" {
		if f, err := os.Create(p); err == nil {
			errLog = f
			fmt.Fprintln(f, "start,op,elapsed_ms,got_conn_ms,reused,was_idle,idle_ms,wrote_ms,local_addr,error")
		}
	}
}

type callTrace struct {
	start           time.Time
	gotConn, wrote  time.Duration
	reused, wasIdle bool
	idle            time.Duration
	local           string
}

func (t *callTrace) clientTrace() *httptrace.ClientTrace {
	return &httptrace.ClientTrace{
		GotConn: func(i httptrace.GotConnInfo) {
			t.gotConn = time.Since(t.start)
			t.reused, t.wasIdle, t.idle = i.Reused, i.WasIdle, i.IdleTime
			if i.Conn != nil {
				t.local = i.Conn.LocalAddr().String()
			}
		},
		WroteRequest: func(httptrace.WroteRequestInfo) { t.wrote = time.Since(t.start) },
	}
}

func (t *callTrace) log(op string, err error) {
	if errLog == nil {
		return
	}
	msg := err.Error()
	if len(msg) > 100 {
		msg = msg[:100]
	}
	errLogMu.Lock()
	fmt.Fprintf(errLog, "%s,%s,%d,%d,%t,%t,%d,%d,%s,%q\n", t.start.Format("15:04:05.000"), op,
		time.Since(t.start).Milliseconds(), t.gotConn.Milliseconds(), t.reused, t.wasIdle,
		t.idle.Milliseconds(), t.wrote.Milliseconds(), t.local, msg)
	errLogMu.Unlock()
}

// Client is the probler REST client shared by every virtual user. GETs carry
// an L8Query in ?body= (a bare GET is refused by the server).
type Client struct {
	base   string // e.g. https://localhost:2443
	prefix string // e.g. /probler
	http   *http.Client
	stats  *Stats
}

func NewClient(base, prefix string, timeout time.Duration, stats *Stats) *Client {
	tr := &http.Transport{
		TLSClientConfig:     &tls.Config{InsecureSkipVerify: true}, // kind uses a self-signed certificate
		MaxIdleConns:        20000,
		MaxIdleConnsPerHost: 20000,
		MaxConnsPerHost:     0,
		IdleConnTimeout:     90 * time.Second,
		DialContext:         (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2:   false,
	}
	return &Client{base: base, prefix: prefix, http: &http.Client{Transport: tr, Timeout: timeout}, stats: stats}
}

// APIError is a non-2xx answer.
type APIError struct {
	Status int
	Body   string
}

func (e *APIError) Error() string {
	b := e.Body
	if len(b) > 300 {
		b = b[:300]
	}
	return fmt.Sprintf("HTTP %d: %s", e.Status, b)
}

// do sends one request and decodes a JSON answer into out (when not nil).
// op names the call in the per-endpoint statistics.
func (c *Client) do(op, method, path, token string, body any, out any) error {
	return c.doAt(c.prefix, op, method, path, token, body, out)
}

// doAt is do under an explicit prefix ("" for the root routes like /auth).
func (c *Client) doAt(prefix, op, method, path, token string, body any, out any) error {
	u := c.base + prefix + path
	var rd io.Reader
	if method == http.MethodGet {
		if body != nil {
			b, _ := json.Marshal(body)
			u += "?body=" + url.QueryEscape(string(b))
		}
	} else if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, u, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	start := time.Now()
	ct := &callTrace{start: start}
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), ct.clientTrace()))
	resp, err := c.http.Do(req)
	if err != nil {
		ct.log(op, err)
		c.stats.http(op, 0, time.Since(start))
		c.stats.recordError(op, err)
		return err
	}
	data, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	c.stats.http(op, resp.StatusCode, time.Since(start))
	if err != nil {
		ct.log(op, err)
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		ae := &APIError{Status: resp.StatusCode, Body: string(data)}
		if !(op == "auth" && resp.StatusCode == http.StatusNotFound) {
			c.stats.recordError(op, ae)
		}
		return ae
	}
	if out != nil && len(data) > 0 {
		dec := json.NewDecoder(bytes.NewReader(data))
		dec.UseNumber()
		if err := dec.Decode(out); err != nil {
			return fmt.Errorf("decode %s %s: %w", method, path, err)
		}
	}
	return nil
}

type queryResult struct {
	List     []map[string]any `json:"list"`
	Metadata map[string]any   `json:"metadata"`
}

func (c *Client) query(op, path, token, text string) ([]map[string]any, error) {
	var r queryResult
	if err := c.do(op, http.MethodGet, path, token, map[string]string{"text": text}, &r); err != nil {
		return nil, err
	}
	return r.List, nil
}

// Login returns a bearer token for the user.
func (c *Client) Login(user, pass string) (string, error) {
	var r struct {
		Token    string      `json:"token"`
		NeedTfa  json.Number `json:"needTfa"`
		SetupTfa json.Number `json:"setupTfa"`
	}
	// /auth is a root route (l8web); older builds served it under the API
	// prefix too, so that is tried when the root answers 404.
	creds := map[string]string{"user": user, "pass": pass}
	err := c.doAt("", "auth", http.MethodPost, "/auth", "", creds, &r)
	var ae *APIError
	if asAPIError(err, &ae) && ae.Status == http.StatusNotFound {
		err = c.doAt(c.prefix, "auth", http.MethodPost, "/auth", "", creds, &r)
	}
	if err != nil {
		return "", err
	}
	if r.NeedTfa == "2" || r.SetupTfa == "2" {
		return "", fmt.Errorf("user %s requires TFA", user)
	}
	if r.Token == "" {
		return "", fmt.Errorf("user %s: no token in the /auth answer", user)
	}
	return r.Token, nil
}

func asAPIError(err error, target **APIError) bool {
	ae, ok := err.(*APIError)
	if ok {
		*target = ae
	}
	return ok
}

func uuid4() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// num reads a JSON number that protobuf JSON may send as a string (int64).
func num(v any) int64 {
	switch x := v.(type) {
	case json.Number:
		n, _ := x.Int64()
		return n
	case string:
		n, _ := strconv.ParseInt(x, 10, 64)
		return n
	case float64:
		return int64(x)
	}
	return 0
}

func str(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

// retry runs fn up to attempts times with a growing pause between tries.
func retry(attempts int, fn func() error) error {
	var err error
	for i := 0; i < attempts; i++ {
		if err = fn(); err == nil {
			return nil
		}
		time.Sleep(time.Duration(500*(i+1)) * time.Millisecond)
	}
	return err
}
