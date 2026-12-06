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
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeProbler answers the calls the tool makes, with Tanto replying 20ms
// after each user message. agentKind lets a test make Tanto answer with a
// system (error) message instead.
type fakeProbler struct {
	mu        sync.Mutex
	users     map[string]bool
	convs     map[string]string // conversationId -> llmProfileId
	msgs      map[string][]map[string]any
	seq       int64
	agentKind int
	valid     map[string]bool // issued tokens still valid; nil = no checks
	issued    int
}

func newFake() *fakeProbler {
	return &fakeProbler{users: map[string]bool{}, convs: map[string]string{}, msgs: map[string][]map[string]any{}, agentKind: msgKindAgent}
}

var convRe = regexp.MustCompile(`conversationId=([0-9a-f-]+)`)

func (f *fakeProbler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	if r.Method != http.MethodGet {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case r.URL.Path == "/probler/auth":
		f.issued++
		tok := fmt.Sprintf("tok-%s-%d", str(body["user"]), f.issued)
		if f.valid != nil {
			f.valid[tok] = true
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"token": tok})
		return
	}
	if f.valid != nil && strings.HasPrefix(r.URL.Path, "/probler/81/") &&
		!f.valid[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")] {
		msg := "Error from single request:invalid Token"
		if f.issued%2 == 0 {
			msg = "Error from single request:Session expired"
		}
		http.Error(w, msg, http.StatusBadRequest)
		return
	}
	switch {
	case r.URL.Path == "/probler"+pathUsers && r.Method == http.MethodPost:
		u := str(body["userId"])
		if f.users[u] {
			http.Error(w, "user already exists", http.StatusBadRequest)
			return
		}
		f.users[u] = true
	case r.URL.Path == "/probler"+pathUsers && r.Method == http.MethodGet:
		var q map[string]string
		_ = json.Unmarshal([]byte(r.URL.Query().Get("body")), &q)
		list := []map[string]any{}
		for u := range f.users {
			if strings.Contains(q["text"], u+",") || strings.Contains(q["text"], u+"]") {
				list = append(list, map[string]any{"userId": u})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"list": list})
	case r.URL.Path == "/probler"+pathLlmProf:
		_ = json.NewEncoder(w).Encode(map[string]any{"list": []map[string]any{
			{"profileId": "llmsim", "providerId": "llmsim", "modelId": "gpt-oss-120b"},
			{"profileId": "default", "providerId": "testllm", "modelId": "gpt-oss-120b"}}})
	case r.URL.Path == "/probler"+pathConv && r.Method == http.MethodPost:
		f.convs[str(body["conversationId"])] = ""
	case r.URL.Path == "/probler"+pathConv && r.Method == http.MethodPatch:
		f.convs[str(body["conversationId"])] = str(body["llmProfileId"])
	case r.URL.Path == "/probler"+pathMsg && r.Method == http.MethodPost:
		conv := str(body["conversationId"])
		f.seq++
		f.msgs[conv] = append(f.msgs[conv], map[string]any{"messageId": body["messageId"], "seq": f.seq, "kind": 1})
		kind := f.agentKind
		go func() {
			time.Sleep(20 * time.Millisecond)
			f.mu.Lock()
			f.seq++
			f.msgs[conv] = append(f.msgs[conv], map[string]any{"messageId": uuid4(), "seq": f.seq, "kind": kind})
			f.mu.Unlock()
		}()
	case r.URL.Path == "/probler"+pathMsg && r.Method == http.MethodGet:
		m := convRe.FindStringSubmatch(r.URL.Query().Get("body"))
		list := []map[string]any{}
		if m != nil {
			all := f.msgs[m[1]]
			for i := len(all) - 1; i >= 0 && len(list) < 10; i-- {
				list = append(list, all[i])
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"list": list})
	default:
		http.NotFound(w, r)
	}
}

func testConfig(t *testing.T, base string) *Config {
	return &Config{Base: base, Prefix: "/probler", AdminUser: "operator", AdminPass: "x", UserPrefix: "scale",
		UserPass: "p", Role: "operator", N: 20, Concurrency: 5, StatePath: filepath.Join(t.TempDir(), "state.json"),
		Profile: "llmsim", Stages: []int{5, 10}, Ramp: 200 * time.Millisecond, Hold: 1500 * time.Millisecond,
		ThinkMin: 50 * time.Millisecond, ThinkMax: 100 * time.Millisecond, Poll: 20 * time.Millisecond,
		ReplyTimeout: 2 * time.Second, Report: 500 * time.Millisecond, HTTPTimeout: 5 * time.Second,
		P99Max: time.Second, MaxFailRate: 0.001, StopOnFail: true, NewConvPerScript: true, SingleShotPct: 100}
}

func TestEndToEnd(t *testing.T) {
	f := newFake()
	srv := httptest.NewTLSServer(f)
	defer srv.Close()
	cfg := testConfig(t, srv.URL)
	stats := NewStats()
	c := NewClient(cfg.Base, cfg.Prefix, cfg.HTTPTimeout, stats)
	st, _ := LoadState(cfg.StatePath)

	if err := SeedUsers(c, cfg); err != nil {
		t.Fatal(err)
	}
	if err := SeedUsers(c, cfg); err != nil { // idempotent
		t.Fatal(err)
	}
	if len(f.users) != cfg.N {
		t.Fatalf("users: %d", len(f.users))
	}
	if err := CountUsers(c, cfg); err != nil {
		t.Fatal(err)
	}
	if err := LoginAll(c, cfg, st); err != nil {
		t.Fatal(err)
	}
	if err := PrepareAll(c, cfg, st); err != nil {
		t.Fatal(err)
	}
	for _, p := range f.convs {
		if p != "llmsim" {
			t.Fatalf("conversation on profile %q", p)
		}
	}
	st2, _ := LoadState(cfg.StatePath)
	if st2.Get("scale-00007").Conv == "" || st2.Get("scale-00007").Token == "" {
		t.Fatal("state not saved")
	}
	if err := Run(c, cfg, st2, stats); err != nil {
		t.Fatal(err)
	}
	if stats.ok.Load() == 0 || stats.timeout.Load() != 0 || stats.failed.Load() != 0 {
		t.Fatalf("ok=%d timeout=%d failed=%d", stats.ok.Load(), stats.timeout.Load(), stats.failed.Load())
	}
}

func TestRefusesRealLLM(t *testing.T) {
	srv := httptest.NewTLSServer(newFake())
	defer srv.Close()
	cfg := testConfig(t, srv.URL)
	cfg.Profile = "default"
	c := NewClient(cfg.Base, cfg.Prefix, cfg.HTTPTimeout, NewStats())
	if err := CheckProfile(c, cfg, "tok"); err == nil {
		t.Fatal("a profile on testllm was accepted")
	}
}

func TestErrorRepliesFailTheStage(t *testing.T) {
	f := newFake()
	f.agentKind = msgKindSystem
	srv := httptest.NewTLSServer(f)
	defer srv.Close()
	cfg := testConfig(t, srv.URL)
	cfg.Stages = []int{5}
	stats := NewStats()
	c := NewClient(cfg.Base, cfg.Prefix, cfg.HTTPTimeout, stats)
	st, _ := LoadState(cfg.StatePath)
	_ = LoginAll(c, cfg, st)
	_ = PrepareAll(c, cfg, st)
	if err := Run(c, cfg, st, stats); err == nil {
		t.Fatal("a stage of error replies passed")
	}
	if stats.errRepl.Load() == 0 {
		t.Fatal("no error replies counted")
	}
}

func TestExpiredTokensAreRefreshed(t *testing.T) {
	f := newFake()
	srv := httptest.NewTLSServer(f)
	defer srv.Close()
	cfg := testConfig(t, srv.URL)
	cfg.Stages = []int{5}
	stats := NewStats()
	c := NewClient(cfg.Base, cfg.Prefix, cfg.HTTPTimeout, stats)
	st, _ := LoadState(cfg.StatePath)
	if err := LoginAll(c, cfg, st); err != nil {
		t.Fatal(err)
	}
	if err := PrepareAll(c, cfg, st); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	f.valid = map[string]bool{} // every token issued so far has expired
	f.mu.Unlock()
	if err := Run(c, cfg, st, stats); err != nil {
		t.Fatal(err)
	}
	if stats.relogins.Load() < 5 || stats.failed.Load() != 0 {
		t.Fatalf("relogins=%d failed=%d", stats.relogins.Load(), stats.failed.Load())
	}
}
