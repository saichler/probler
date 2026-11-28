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
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Stats collects HTTP results per endpoint and Tanto turn results. Turn
// latencies are kept per window (reset by Window) and per stage (reset by
// Stage) so both the periodic line and the stage verdict have percentiles.
type Stats struct {
	mu       sync.Mutex
	ops      map[string]*opStats
	errs     map[string]int64
	window   []time.Duration
	stage    []time.Duration
	active   atomic.Int64
	sent     atomic.Int64
	ok       atomic.Int64
	timeout  atomic.Int64
	failed   atomic.Int64 // send refused or poll errors that ended the turn
	dup      atomic.Int64 // more than one agent reply to one message
	errRepl  atomic.Int64 // replies of kind system (2): an error reply
	relogins atomic.Int64 // token refreshes after an expired token

	stSent, stOk, stTimeout, stFailed, stDup, stErr atomic.Int64
}

// errorKey groups an error by endpoint and message, with IDs removed.
var idRe = regexp.MustCompile(`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{3,}`)

func (s *Stats) recordError(op string, err error) {
	msg := err.Error()
	if len(msg) > 120 {
		msg = msg[:120]
	}
	key := op + ": " + idRe.ReplaceAllString(msg, "#")
	s.mu.Lock()
	if s.errs == nil {
		s.errs = map[string]int64{}
	}
	s.errs[key]++
	s.mu.Unlock()
}

// ErrorReport lists the distinct errors, most frequent first.
func (s *Stats) ErrorReport() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	keys := make([]string, 0, len(s.errs))
	for k := range s.errs {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return s.errs[keys[i]] > s.errs[keys[j]] })
	var b strings.Builder
	for i, k := range keys {
		if i == 15 {
			fmt.Fprintf(&b, "... %d more kinds\n", len(keys)-15)
			break
		}
		fmt.Fprintf(&b, "%8d  %s\n", s.errs[k], k)
	}
	return b.String()
}

type opStats struct {
	count   int64
	byCode  map[int]int64
	latency []time.Duration
}

func NewStats() *Stats { return &Stats{ops: map[string]*opStats{}} }

func (s *Stats) http(op string, code int, d time.Duration) {
	s.mu.Lock()
	o := s.ops[op]
	if o == nil {
		o = &opStats{byCode: map[int]int64{}}
		s.ops[op] = o
	}
	o.count++
	o.byCode[code]++
	if len(o.latency) < 2_000_000 {
		o.latency = append(o.latency, d)
	}
	s.mu.Unlock()
}

func (s *Stats) turnSent() { s.sent.Add(1); s.stSent.Add(1) }

func (s *Stats) turnOK(d time.Duration) {
	s.ok.Add(1)
	s.stOk.Add(1)
	s.mu.Lock()
	s.window = append(s.window, d)
	s.stage = append(s.stage, d)
	s.mu.Unlock()
}

func (s *Stats) turnTimeout() { s.timeout.Add(1); s.stTimeout.Add(1) }
func (s *Stats) turnFailed()  { s.failed.Add(1); s.stFailed.Add(1) }
func (s *Stats) turnDup()     { s.dup.Add(1); s.stDup.Add(1) }
func (s *Stats) turnErrReply() {
	s.errRepl.Add(1)
	s.stErr.Add(1)
}

func pct(d []time.Duration, p float64) time.Duration {
	if len(d) == 0 {
		return 0
	}
	i := int(float64(len(d)-1) * p)
	return d[i]
}

// Window returns and resets the latencies of the last window, sorted.
func (s *Stats) Window() []time.Duration {
	s.mu.Lock()
	w := s.window
	s.window = nil
	s.mu.Unlock()
	sort.Slice(w, func(i, j int) bool { return w[i] < w[j] })
	return w
}

// StageResult is the verdict input of one stage hold.
type StageResult struct {
	Sent, OK, Timeout, Failed, Dup, ErrReply int64
	P50, P90, P99, Max                       time.Duration
}

func (r StageResult) FailRate() float64 {
	if r.Sent == 0 {
		return 0
	}
	return float64(r.Timeout+r.Failed) / float64(r.Sent)
}

// ResetStage starts counting a new stage (the hold part).
func (s *Stats) ResetStage() {
	s.mu.Lock()
	s.stage = nil
	s.mu.Unlock()
	s.stSent.Store(0)
	s.stOk.Store(0)
	s.stTimeout.Store(0)
	s.stFailed.Store(0)
	s.stDup.Store(0)
	s.stErr.Store(0)
}

func (s *Stats) Stage() StageResult {
	s.mu.Lock()
	d := append([]time.Duration(nil), s.stage...)
	s.mu.Unlock()
	sort.Slice(d, func(i, j int) bool { return d[i] < d[j] })
	r := StageResult{Sent: s.stSent.Load(), OK: s.stOk.Load(), Timeout: s.stTimeout.Load(),
		Failed: s.stFailed.Load(), Dup: s.stDup.Load(), ErrReply: s.stErr.Load()}
	r.P50, r.P90, r.P99 = pct(d, 0.50), pct(d, 0.90), pct(d, 0.99)
	if len(d) > 0 {
		r.Max = d[len(d)-1]
	}
	return r
}

// HTTPReport prints the per-endpoint table.
func (s *Stats) HTTPReport() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	names := make([]string, 0, len(s.ops))
	for k := range s.ops {
		names = append(names, k)
	}
	sort.Strings(names)
	var b strings.Builder
	fmt.Fprintf(&b, "%-10s %10s %10s %10s %10s  %s\n", "endpoint", "calls", "p50", "p99", "max", "status codes")
	for _, n := range names {
		o := s.ops[n]
		l := append([]time.Duration(nil), o.latency...)
		sort.Slice(l, func(i, j int) bool { return l[i] < l[j] })
		var mx time.Duration
		if len(l) > 0 {
			mx = l[len(l)-1]
		}
		codes := make([]string, 0, len(o.byCode))
		for c, v := range o.byCode {
			codes = append(codes, fmt.Sprintf("%d:%d", c, v))
		}
		sort.Strings(codes)
		fmt.Fprintf(&b, "%-10s %10d %10s %10s %10s  %s\n", n, o.count, rnd(pct(l, .5)), rnd(pct(l, .99)), rnd(mx), strings.Join(codes, " "))
	}
	return b.String()
}

func rnd(d time.Duration) string {
	if d < time.Millisecond {
		return d.Round(time.Microsecond).String()
	}
	return d.Round(time.Millisecond).String()
}
