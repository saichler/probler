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

// tanto-scale: load tool for the Tanto scale test (plans/tanto-scale-test.md).
// It seeds scale users, logs them in, prepares their Tanto conversations and
// drives staged chat load through probler's REST API, with Tanto answering
// through the llmsim LLM simulator.
package main

import (
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Base, Prefix         string
	AdminUser, AdminPass string
	UserPrefix, UserPass string
	Role                 string
	N, Concurrency       int
	StatePath            string
	Profile              string
	AllowRealLLM         bool
	Stages               []int
	Ramp, Hold           time.Duration
	ThinkMin, ThinkMax   time.Duration
	ParallelChats        bool
	Poll, ReplyTimeout   time.Duration
	Report, HTTPTimeout  time.Duration
	P99Max               time.Duration
	MaxFailRate          float64
	StopOnFail           bool
	NewConvPerScript     bool
	Catalog, CSV         string
	SingleShotPct        int
	Chats                int
}

const usage = `tanto-scale <command> [flags]

Commands (in order):
  seed-users   create the scale users (admin account)
  count-users  count the scale users on the server
  login        log every scale user in, tokens go to the state file
  prepare      the users' Tanto conversations on the simulator profile (-chats, at least one)
  run          staged load
  cleanup      delete the scale users

Run "tanto-scale <command> -h" for the flags.
`

func main() {
	if len(os.Args) < 2 || os.Args[1] == "-h" || os.Args[1] == "--help" {
		fmt.Print(usage)
		os.Exit(2)
	}
	cmd := os.Args[1]
	cfg := &Config{}
	fs := flag.NewFlagSet(cmd, flag.ExitOnError)
	fs.StringVar(&cfg.Base, "base", "https://localhost:2443", "probler web address")
	fs.StringVar(&cfg.Prefix, "api-prefix", "/probler", "API prefix")
	fs.StringVar(&cfg.AdminUser, "admin-user", "operator", "account that creates and deletes users")
	fs.StringVar(&cfg.AdminPass, "admin-pass", "Oper123!", "its password")
	fs.StringVar(&cfg.UserPrefix, "user-prefix", "scale", "scale user IDs are <prefix>-00001 ...")
	fs.StringVar(&cfg.UserPass, "user-pass", "Tq8!vLs2#Rw9", "password of every scale user")
	fs.StringVar(&cfg.Role, "role", "operator", "role of the scale users")
	fs.IntVar(&cfg.N, "n", 10000, "number of scale users")
	fs.IntVar(&cfg.Concurrency, "concurrency", 50, "parallel requests for seed-users, login, prepare and cleanup")
	fs.StringVar(&cfg.StatePath, "state", "tanto-scale-state.json", "state file (tokens, conversations)")
	fs.StringVar(&cfg.Profile, "profile", "llmsim", "LLM profile of the scale conversations")
	fs.BoolVar(&cfg.AllowRealLLM, "allow-real-llm", false, "allow a profile whose provider is not llmsim")
	stages := fs.String("stages", "100,500,1000,2500,5000,10000", "active users per stage")
	fs.DurationVar(&cfg.Ramp, "ramp", 5*time.Minute, "ramp time per stage")
	fs.DurationVar(&cfg.Hold, "hold", 15*time.Minute, "hold time per stage (the judged part)")
	thinkSpec := fs.String("think", "5s..30s", "think time between turns, min..max")
	fs.BoolVar(&cfg.ParallelChats, "parallel-chats", false, "run all -chats of a user at once instead of one at a time")
	fs.DurationVar(&cfg.Poll, "poll", time.Second, "reply poll interval (jittered)")
	fs.DurationVar(&cfg.ReplyTimeout, "reply-timeout", 120*time.Second, "a turn without a reply by then is a timeout")
	fs.DurationVar(&cfg.Report, "report", 10*time.Second, "progress line interval")
	fs.DurationVar(&cfg.HTTPTimeout, "http-timeout", 60*time.Second, "timeout of one HTTP request")
	fs.DurationVar(&cfg.P99Max, "p99-max", 5*time.Second, "stage passes with turn p99 at or below this")
	fs.Float64Var(&cfg.MaxFailRate, "max-fail-rate", 0.001, "stage passes with failed turns at or below this fraction")
	fs.BoolVar(&cfg.StopOnFail, "stop-on-fail", true, "stop after the first failing stage")
	fs.BoolVar(&cfg.NewConvPerScript, "new-conv-per-script", true, "a new Tanto conversation for every script")
	fs.StringVar(&cfg.Catalog, "catalog", "", "llmsim scenarios/catalog/conversation.json for multi-turn scripts")
	fs.StringVar(&cfg.CSV, "csv", "", "write the progress lines to this CSV file")
	fs.IntVar(&cfg.SingleShotPct, "single-shot-pct", 30, "percent of scripts that are single #sim:<flavor> turns")
	fs.IntVar(&cfg.Chats, "chats", 5, "open Tanto chats per user, each running one catalog script in a cycle; the user sends each turn to the next chat (0 = one script at a time, see -new-conv-per-script)")
	_ = fs.Parse(os.Args[2:])

	var err error
	if cfg.Stages, err = parseStages(*stages); err != nil {
		fail(err)
	}
	if cfg.ThinkMin, cfg.ThinkMax, err = parseRange(*thinkSpec); err != nil {
		fail(err)
	}

	stats := NewStats()
	c := NewClient(cfg.Base, cfg.Prefix, cfg.HTTPTimeout, stats)
	st, err := LoadState(cfg.StatePath)
	if err != nil {
		fail(err)
	}

	switch cmd {
	case "seed-users":
		err = SeedUsers(c, cfg)
	case "count-users":
		err = CountUsers(c, cfg)
	case "login":
		err = LoginAll(c, cfg, st)
	case "prepare":
		err = PrepareAll(c, cfg, st)
	case "run":
		err = Run(c, cfg, st, stats)
	case "cleanup":
		err = Cleanup(c, cfg)
	default:
		fmt.Print(usage)
		os.Exit(2)
	}
	if cmd != "run" {
		fmt.Print(stats.HTTPReport())
		if e := stats.ErrorReport(); e != "" {
			fmt.Println("errors (count, endpoint: message):")
			fmt.Print(e)
		}
	}
	if err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "error:", err)
	os.Exit(1)
}

func parseStages(s string) ([]int, error) {
	var out []int
	for _, p := range strings.Split(s, ",") {
		n, err := strconv.Atoi(strings.TrimSpace(p))
		if err != nil || n <= 0 {
			return nil, fmt.Errorf("bad stage %q", p)
		}
		if len(out) > 0 && n < out[len(out)-1] {
			return nil, fmt.Errorf("stages must not shrink: %s", s)
		}
		out = append(out, n)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no stages")
	}
	return out, nil
}

func parseRange(s string) (time.Duration, time.Duration, error) {
	a, b, found := strings.Cut(s, "..")
	min, err := time.ParseDuration(strings.TrimSpace(a))
	if err != nil {
		return 0, 0, fmt.Errorf("bad -think %q", s)
	}
	if !found {
		return min, min, nil
	}
	max, err := time.ParseDuration(strings.TrimSpace(b))
	if err != nil || max < min {
		return 0, 0, fmt.Errorf("bad -think %q", s)
	}
	return min, max, nil
}
