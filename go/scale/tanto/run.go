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
	"context"
	"encoding/csv"
	"fmt"
	"math/rand/v2"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Run drives the load stages: each stage ramps the active users up to its
// size, holds, and is judged on the hold. Users stay active across stages.
func Run(c *Client, cfg *Config, st *State, stats *Stats) error {
	if max := cfg.Stages[len(cfg.Stages)-1]; max > cfg.N {
		return fmt.Errorf("the largest stage (%d) is above -n (%d)", max, cfg.N)
	}
	first := st.Get(userID(cfg.UserPrefix, 1))
	if first.Token == "" {
		return fmt.Errorf("no tokens in %s: run login and prepare first", cfg.StatePath)
	}
	if cfg.Chats > 0 && len(first.Convs) < cfg.Chats {
		return fmt.Errorf("%s has %d open chats, not %d: run prepare -chats %d first", userID(cfg.UserPrefix, 1),
			len(first.Convs), cfg.Chats, cfg.Chats)
	}
	if err := CheckProfile(c, cfg, first.Token); err != nil {
		return err
	}
	catalog, err := LoadScripts(cfg.Catalog)
	if err != nil {
		return err
	}
	if cfg.Chats > 0 && len(catalog) == 0 {
		return fmt.Errorf("-chats needs the -catalog scripts")
	}
	if cfg.Chats > 0 {
		fmt.Printf("scripts: %d conversations from the catalog; %d open chats per user, each running one in a cycle\n", len(catalog), cfg.Chats)
	} else {
		fmt.Printf("scripts: %d conversations from the catalog, %d single shots (%d%%)\n", len(catalog), len(singleShots), cfg.SingleShotPct)
	}

	var out *csv.Writer
	if cfg.CSV != "" {
		f, err := os.Create(cfg.CSV)
		if err != nil {
			return err
		}
		defer f.Close()
		out = csv.NewWriter(f)
		defer out.Flush()
		_ = out.Write([]string{"time", "elapsed_s", "stage", "active", "sent", "ok", "timeout", "failed", "error_replies",
			"multi_replies", "turns_per_s", "p50_ms", "p90_ms", "p99_ms", "max_ms"})
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var wg sync.WaitGroup
	start := time.Now()
	stageName := ""
	var stageMu sync.Mutex

	// Periodic line.
	go func() {
		t := time.NewTicker(cfg.Report)
		defer t.Stop()
		var lastOK int64
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				w := stats.Window()
				ok := stats.ok.Load()
				rate := float64(ok-lastOK) / cfg.Report.Seconds()
				lastOK = ok
				var mx time.Duration
				if len(w) > 0 {
					mx = w[len(w)-1]
				}
				stageMu.Lock()
				sn := stageName
				stageMu.Unlock()
				fmt.Printf("[%6.0fs] %-6s active=%-5d sent=%-7d ok=%-7d timeout=%-5d failed=%-5d errReply=%-5d %6.1f turns/s  p50=%s p90=%s p99=%s max=%s\n",
					time.Since(start).Seconds(), sn, stats.active.Load(), stats.sent.Load(), ok, stats.timeout.Load(),
					stats.failed.Load(), stats.errRepl.Load(), rate, rnd(pct(w, .5)), rnd(pct(w, .9)), rnd(pct(w, .99)), rnd(mx))
				if out != nil {
					ms := func(d time.Duration) string { return strconv.FormatInt(d.Milliseconds(), 10) }
					_ = out.Write([]string{time.Now().Format(time.RFC3339), fmt.Sprintf("%.0f", time.Since(start).Seconds()), sn,
						strconv.FormatInt(stats.active.Load(), 10), strconv.FormatInt(stats.sent.Load(), 10), strconv.FormatInt(ok, 10),
						strconv.FormatInt(stats.timeout.Load(), 10), strconv.FormatInt(stats.failed.Load(), 10),
						strconv.FormatInt(stats.errRepl.Load(), 10), strconv.FormatInt(stats.dup.Load(), 10),
						fmt.Sprintf("%.1f", rate), ms(pct(w, .5)), ms(pct(w, .9)), ms(pct(w, .99)), ms(mx)})
					out.Flush()
				}
			}
		}
	}()

	running := 0
	var results []string
	passedAll := true
	for _, size := range cfg.Stages {
		stageMu.Lock()
		stageName = fmt.Sprintf("S%d", size)
		stageMu.Unlock()
		fmt.Printf("=== stage %d users: ramp %s, hold %s ===\n", size, cfg.Ramp, cfg.Hold)
		toAdd := size - running
		if toAdd > 0 {
			gap := cfg.Ramp / time.Duration(toAdd)
			for i := 0; i < toAdd; i++ {
				running++
				u := userID(cfg.UserPrefix, running)
				wg.Add(1)
				go func(u string, seed uint64) {
					defer wg.Done()
					vuser(ctx, c, cfg, st.Get(u), u, stats, catalog, seed)
				}(u, uint64(running))
				if gap > 0 {
					time.Sleep(gap)
				}
			}
		}
		stats.ResetStage()
		time.Sleep(cfg.Hold)
		r := stats.Stage()
		pass := r.Sent > 0 && r.P99 <= cfg.P99Max && r.FailRate() <= cfg.MaxFailRate
		verdict := "PASS"
		if !pass {
			verdict = "FAIL"
			passedAll = false
		}
		line := fmt.Sprintf("stage %-6d %s  sent=%d ok=%d timeout=%d failed=%d errReply=%d multiReply=%d fail=%.3f%%  p50=%s p90=%s p99=%s max=%s",
			size, verdict, r.Sent, r.OK, r.Timeout, r.Failed, r.ErrReply, r.Dup, 100*r.FailRate(), rnd(r.P50), rnd(r.P90), rnd(r.P99), rnd(r.Max))
		fmt.Println(line)
		results = append(results, line)
		if !pass && cfg.StopOnFail {
			fmt.Println("stopping: the stage did not pass")
			break
		}
	}
	cancel()
	fmt.Println("waiting for in-flight turns to end...")
	waitTimeout(&wg, cfg.ReplyTimeout+10*time.Second)

	fmt.Println("\n===== summary =====")
	fmt.Printf("token refreshes: %d\n", stats.relogins.Load())
	for _, l := range results {
		fmt.Println(l)
	}
	fmt.Println()
	fmt.Print(stats.HTTPReport())
	if e := stats.ErrorReport(); e != "" {
		fmt.Println("\nerrors (count, endpoint: message):")
		fmt.Print(e)
	}
	if !passedAll {
		return fmt.Errorf("at least one stage failed")
	}
	return nil
}

func waitTimeout(wg *sync.WaitGroup, d time.Duration) {
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(d):
		fmt.Println("some virtual users were still in a turn when the run ended")
	}
}

// vuser is one simulated user: it runs scripts back to back, waiting a think
// time between turns, until the context ends.
func vuser(ctx context.Context, c *Client, cfg *Config, us *UserState, userId string, stats *Stats,
	catalog []catalogScript, seed uint64) {
	stats.active.Add(1)
	defer stats.active.Add(-1)
	ss := &session{c: c, user: userId, pass: cfg.UserPass, token: us.Token, stats: stats}
	r := rand.New(rand.NewPCG(seed, uint64(time.Now().UnixNano())))
	if cfg.Chats > 0 {
		chatUser(ctx, c, cfg, ss, us, stats, catalog, r)
		return
	}
	conv := us.Conv
	firstScript := true
	// Spread the first turns of a ramp over the think time.
	if !sleepCtx(ctx, think(r, cfg)) {
		return
	}
	for ctx.Err() == nil {
		s := pick(r, catalog, cfg.SingleShotPct)
		if !firstScript || conv == "" {
			if cfg.NewConvPerScript || conv == "" {
				var id string
				err := ss.call(func(tok string) error {
					var e error
					id, e = NewAgentConversation(c, tok, userId, "scale "+s.ID, cfg.Profile)
					return e
				})
				if err != nil {
					// The user could not start a session: one failed turn.
					stats.turnSent()
					stats.turnFailed()
					if !sleepCtx(ctx, think(r, cfg)) {
						return
					}
					continue
				}
				conv = id
			}
		}
		firstScript = false
		for _, body := range s.Turns {
			if ctx.Err() != nil {
				return
			}
			turn(c, cfg, ss, conv, body, stats, r)
			if !sleepCtx(ctx, think(r, cfg)) {
				return
			}
		}
	}
}

// chatUser keeps the user's open chats active: each chat runs one catalog
// script in a cycle (after its last turn it starts again from the first, in
// the same conversation, so the conversation keeps growing), and the user
// sends each turn to the next chat, with think time between turns.
func chatUser(ctx context.Context, c *Client, cfg *Config, ss *session, us *UserState, stats *Stats,
	catalog []catalogScript, r *rand.Rand) {
	type chat struct {
		conv   string
		script Script
		next   int
	}
	chats := make([]*chat, 0, cfg.Chats)
	for _, conv := range us.Convs[:cfg.Chats] {
		chats = append(chats, &chat{conv: conv, script: pickCatalog(r, catalog)})
	}
	if cfg.ParallelChats {
		// Every chat of the user at once, each turn right after the previous
		// one's reply (plus the think time, if any): the most load per user.
		var wg sync.WaitGroup
		for i, ch := range chats {
			wg.Add(1)
			go func(ch *chat, r *rand.Rand) {
				defer wg.Done()
				for ctx.Err() == nil {
					turn(c, cfg, ss, ch.conv, ch.script.Turns[ch.next], stats, r)
					ch.next = (ch.next + 1) % len(ch.script.Turns)
					if !sleepCtx(ctx, think(r, cfg)) {
						return
					}
				}
			}(ch, rand.New(rand.NewPCG(r.Uint64(), uint64(i))))
		}
		wg.Wait()
		return
	}
	// Spread the first turns of a ramp over the think time.
	if !sleepCtx(ctx, think(r, cfg)) {
		return
	}
	for i := r.IntN(len(chats)); ctx.Err() == nil; i = (i + 1) % len(chats) {
		ch := chats[i]
		turn(c, cfg, ss, ch.conv, ch.script.Turns[ch.next], stats, r)
		ch.next = (ch.next + 1) % len(ch.script.Turns)
		if !sleepCtx(ctx, think(r, cfg)) {
			return
		}
	}
}

func think(r *rand.Rand, cfg *Config) time.Duration {
	if cfg.ThinkMax <= cfg.ThinkMin {
		return cfg.ThinkMin
	}
	return cfg.ThinkMin + time.Duration(r.Int64N(int64(cfg.ThinkMax-cfg.ThinkMin)))
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// turn sends one message and waits for Tanto's reply: an agent message
// (kind 3) after the sent one in the conversation. A system message (kind 2)
// after it counts as an error reply. The turn always runs to its end (reply or
// timeout), even when the run is stopping, so its result is counted.
func turn(c *Client, cfg *Config, ss *session, conv, body string, stats *Stats, r *rand.Rand) {
	msgId := uuid4()
	m := map[string]any{"messageId": msgId, "conversationId": conv, "body": body, "llmProfileId": cfg.Profile}
	sent := time.Now()
	if err := ss.call(func(tok string) error { return c.do("msg-add", http.MethodPost, pathMsg, tok, m, nil) }); err != nil {
		stats.turnSent()
		stats.turnFailed()
		return
	}
	stats.turnSent()
	q := "select * from ChatMessage where conversationId=" + conv + " sort-by seq descending limit 10 page 0"
	deadline := sent.Add(cfg.ReplyTimeout)
	var mySeq int64 = -1
	pollErrors := 0
	// The first polls come quickly so a fast reply is measured close to its
	// real latency; the gap then doubles up to -poll. Jitter (±25%) keeps
	// thousands of pollers from lining up.
	gap := 100 * time.Millisecond
	for time.Now().Before(deadline) {
		if gap > cfg.Poll {
			gap = cfg.Poll
		}
		time.Sleep(gap*3/4 + time.Duration(r.Int64N(int64(gap/2)+1)))
		gap *= 2
		var list []map[string]any
		err := ss.call(func(tok string) error {
			var e error
			list, e = c.query("msg-poll", pathMsg, tok, q)
			return e
		})
		if err != nil {
			pollErrors++
			if pollErrors >= 10 {
				stats.turnFailed()
				return
			}
			continue
		}
		if mySeq < 0 {
			for _, x := range list {
				if str(x["messageId"]) == msgId {
					mySeq = num(x["seq"])
				}
			}
			if mySeq < 0 {
				continue // not stored yet
			}
		}
		agent, system := 0, 0
		for _, x := range list {
			if num(x["seq"]) <= mySeq {
				continue
			}
			switch num(x["kind"]) {
			case msgKindAgent:
				agent++
			case msgKindSystem:
				system++
			}
		}
		if agent > 0 {
			stats.turnOK(time.Since(sent))
			if agent > 1 {
				stats.turnDup()
			}
			return
		}
		if system > 0 {
			// An error answer is a failed turn for the stage verdict; the
			// fault phases read errReply on its own.
			stats.turnErrReply()
			stats.turnFailed()
			return
		}
	}
	stats.turnTimeout()
}

// session holds a virtual user's bearer token. Tokens expire (one hour on
// probler), so a call refused for its token logs the user in again and is
// retried once.
type session struct {
	c     *Client
	user  string
	pass  string
	stats *Stats
	mu    sync.Mutex
	token string
}

func (s *session) current() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.token
}

func (s *session) relogin(old string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.token != old {
		return nil // another call already refreshed it
	}
	tok, err := s.c.Login(s.user, s.pass)
	if err != nil {
		return err
	}
	s.token = tok
	s.stats.relogins.Add(1)
	return nil
}

func (s *session) call(fn func(token string) error) error {
	tok := s.current()
	err := fn(tok)
	if !isTokenError(err) {
		return err
	}
	if lerr := s.relogin(tok); lerr != nil {
		return lerr
	}
	return fn(s.current())
}

func isTokenError(err error) bool {
	ae, ok := err.(*APIError)
	if !ok {
		return false
	}
	body := strings.ToLower(ae.Body)
	return ae.Status == http.StatusUnauthorized || strings.Contains(body, "invalid token") ||
		strings.Contains(body, "session expired")
}
