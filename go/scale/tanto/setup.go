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
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	pathUsers   = "/73/users"
	pathConv    = "/81/ChatConv"
	pathMsg     = "/81/ChatMsg"
	pathLlmProf = "/79/LlmProf"

	peerKindAgent = 3
	msgKindSystem = 2
	msgKindAgent  = 3
)

func userID(prefix string, i int) string { return fmt.Sprintf("%s-%05d", prefix, i) }

// pool runs fn(1..n) on concurrency workers and prints progress every 5s.
func pool(name string, n, concurrency int, fn func(i int) error) (okCount, failCount int64) {
	var next, ok, fail atomic.Int64
	start := time.Now()
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(5 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				el := time.Since(start).Seconds()
				fmt.Printf("  %s: %d ok, %d failed of %d (%.0f/s)\n", name, ok.Load(), fail.Load(), n, float64(ok.Load()+fail.Load())/el)
			}
		}
	}()
	var wg sync.WaitGroup
	var firstErr sync.Once
	for w := 0; w < concurrency; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1))
				if i > n {
					return
				}
				if err := fn(i); err != nil {
					fail.Add(1)
					firstErr.Do(func() { fmt.Printf("  %s: first error (item %d): %v\n", name, i, err) })
				} else {
					ok.Add(1)
				}
			}
		}()
	}
	wg.Wait()
	close(done)
	el := time.Since(start)
	fmt.Printf("%s: %d ok, %d failed of %d in %s (%.1f/s)\n", name, ok.Load(), fail.Load(), n, el.Round(time.Millisecond),
		float64(n)/el.Seconds())
	return ok.Load(), fail.Load()
}

// SeedUsers creates the scale users through the admin account. A user that
// already exists counts as done, so the step can be re-run.
func SeedUsers(c *Client, cfg *Config) error {
	token, err := c.Login(cfg.AdminUser, cfg.AdminPass)
	if err != nil {
		return fmt.Errorf("admin login: %w", err)
	}
	var existed atomic.Int64
	_, fail := pool("seed-users", cfg.N, cfg.Concurrency, func(i int) error {
		u := userID(cfg.UserPrefix, i)
		body := map[string]any{
			"userId":   u,
			"fullName": fmt.Sprintf("Scale User %05d", i),
			"password": map[string]string{"hash": cfg.UserPass},
			"roles":    map[string]bool{cfg.Role: true},
		}
		return retry(3, func() error {
			err := c.do("user-add", http.MethodPost, pathUsers, token, body, nil)
			if ae, ok := err.(*APIError); ok && strings.Contains(strings.ToLower(ae.Body), "exist") {
				existed.Add(1)
				return nil
			}
			return err
		})
	})
	if existed.Load() > 0 {
		fmt.Printf("seed-users: %d already existed\n", existed.Load())
	}
	if fail > 0 {
		return fmt.Errorf("%d users were not created", fail)
	}
	return nil
}

// CountUsers reports how many scale users the server has.
func CountUsers(c *Client, cfg *Config) error {
	token, err := c.Login(cfg.AdminUser, cfg.AdminPass)
	if err != nil {
		return fmt.Errorf("admin login: %w", err)
	}
	var found atomic.Int64
	// Batches of 100 IDs per query keep each answer small.
	batches := (cfg.N + 99) / 100
	_, fail := pool("count-users", batches, 8, func(b int) error {
		ids := make([]string, 0, 100)
		for i := (b-1)*100 + 1; i <= b*100 && i <= cfg.N; i++ {
			ids = append(ids, userID(cfg.UserPrefix, i))
		}
		list, err := c.query("user-get", pathUsers, token, "select userId from L8User where userId in ["+
			strings.Join(ids, ",")+"] limit 100 page 0")
		if err != nil {
			return err
		}
		found.Add(int64(len(list)))
		return nil
	})
	fmt.Printf("count-users: %d of %d scale users exist\n", found.Load(), cfg.N)
	if fail > 0 {
		return fmt.Errorf("%d count queries failed", fail)
	}
	return nil
}

// LoginAll logs every scale user in and keeps the tokens in the state file.
func LoginAll(c *Client, cfg *Config, st *State) error {
	_, fail := pool("login", cfg.N, cfg.Concurrency, func(i int) error {
		u := userID(cfg.UserPrefix, i)
		var tok string
		err := retry(3, func() error {
			t, err := c.Login(u, cfg.UserPass)
			tok = t
			return err
		})
		if err != nil {
			return err
		}
		st.Update(u, func(us *UserState) { us.Token = tok })
		return nil
	})
	if err := st.Save(); err != nil {
		return err
	}
	if fail > 0 {
		return fmt.Errorf("%d logins failed", fail)
	}
	return nil
}

// CheckProfile refuses to go on unless the profile runs on the simulator, so
// a scale run can never send its load to a real LLM.
func CheckProfile(c *Client, cfg *Config, token string) error {
	list, err := c.query("prof-get", pathLlmProf, token, "select * from L8LlmProfile")
	if err != nil {
		return fmt.Errorf("read LLM profiles: %w", err)
	}
	for _, p := range list {
		if str(p["profileId"]) != cfg.Profile {
			continue
		}
		prov := str(p["providerId"])
		if !strings.HasPrefix(prov, "llmsim") && !cfg.AllowRealLLM {
			return fmt.Errorf("profile %q uses provider %q, not the simulator (pass -allow-real-llm to override)", cfg.Profile, prov)
		}
		fmt.Printf("profile %q -> provider %q, model %q\n", cfg.Profile, prov, str(p["modelId"]))
		return nil
	}
	return fmt.Errorf("LLM profile %q not found", cfg.Profile)
}

// NewAgentConversation creates a Tanto conversation of the user and points it
// at the profile.
func NewAgentConversation(c *Client, token, userId, title, profile string) (string, error) {
	id := uuid4()
	hdr := map[string]any{"conversationId": id, "peerKind": peerKindAgent, "peerKey": "agent|" + userId, "title": title}
	if err := c.do("conv-add", http.MethodPost, pathConv, token, hdr, nil); err != nil {
		return "", err
	}
	// The conversation may reach its owner a moment after the POST answers.
	err := retry(5, func() error {
		return c.do("conv-patch", http.MethodPatch, pathConv, token, map[string]any{"conversationId": id, "llmProfileId": profile}, nil)
	})
	return id, err
}

// PrepareAll gives every scale user its Tanto conversations on the profile:
// one for the script-at-a-time mode, -chats for the open chats.
func PrepareAll(c *Client, cfg *Config, st *State) error {
	first := st.Get(userID(cfg.UserPrefix, 1))
	if first.Token == "" {
		return fmt.Errorf("no tokens in %s: run login first", cfg.StatePath)
	}
	if err := CheckProfile(c, cfg, first.Token); err != nil {
		return err
	}
	_, fail := pool("prepare", cfg.N, cfg.Concurrency, func(i int) error {
		u := userID(cfg.UserPrefix, i)
		us := st.Get(u)
		if us.Token == "" {
			return fmt.Errorf("%s has no token", u)
		}
		if us.Conv == "" {
			id, err := NewAgentConversation(c, us.Token, u, "scale", cfg.Profile)
			if err != nil {
				return err
			}
			st.Update(u, func(x *UserState) { x.Conv = id })
		}
		// The first open chat is the user's conversation; the others are new.
		for {
			have := 0
			st.Update(u, func(x *UserState) {
				if len(x.Convs) == 0 {
					x.Convs = []string{x.Conv}
				}
				have = len(x.Convs)
			})
			if have >= cfg.Chats {
				return nil
			}
			id, err := NewAgentConversation(c, us.Token, u, fmt.Sprintf("scale chat %d", have+1), cfg.Profile)
			if err != nil {
				return err
			}
			st.Update(u, func(x *UserState) { x.Convs = append(x.Convs, id) })
		}
	})
	if err := st.Save(); err != nil {
		return err
	}
	if fail > 0 {
		return fmt.Errorf("%d conversations were not prepared", fail)
	}
	return nil
}

// Cleanup deletes the scale users.
func Cleanup(c *Client, cfg *Config) error {
	token, err := c.Login(cfg.AdminUser, cfg.AdminPass)
	if err != nil {
		return fmt.Errorf("admin login: %w", err)
	}
	_, fail := pool("cleanup", cfg.N, cfg.Concurrency, func(i int) error {
		u := userID(cfg.UserPrefix, i)
		return retry(3, func() error {
			return c.do("user-del", http.MethodDelete, pathUsers, token,
				map[string]string{"text": "select * from L8User where userId='" + u + "'"}, nil)
		})
	})
	if fail > 0 {
		return fmt.Errorf("%d users were not deleted", fail)
	}
	return nil
}
