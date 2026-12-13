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

package common

import (
	"bytes"
	"fmt"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Stall watch: a diagnostic that finds where a request hangs. Every few
// seconds it takes a dump of all goroutines and logs, with its stack, every
// goroutine of the request path (see stallMatch) that has stayed blocked at
// the same place longer than the threshold. Enabled by
// L8_STALLWATCH_SECONDS (the threshold, e.g. 15); L8_STALLWATCH_MATCH
// replaces the default list of frames that mark the request path.
//
// The dump stops the process for a few milliseconds per thousand goroutines,
// so it is off unless the environment variable is set.

const stallWatchInterval = 5 * time.Second

var defaultStallMatch = []string{
	"serveHttp",                          // l8web: an HTTP request
	"(*RX).handleMessage",                // l8bus: a request or notification being handled
	"(*RX).notifyRawDataListener",        // l8bus: the vnic's single receive goroutine
	"(*RX).handleFromQueue",              // l8bus: the vnic's single non-request handler
	"(*ByteQueue).Add",                   // l8utils: a send blocked on a full queue
	"(*Queue).Add",                       // l8utils: a handler queue that is full
	"(*VirtualNetworkInterface).request", // l8bus: waiting for a reply
	"(*VirtualNetworkInterface).Forward",
}

// idleFrames mark a goroutine that waits for work, not one that is stuck.
var idleFrames = []string{
	"queues.(*ByteQueue).Next",
	"queues.(*Queue).Next",
}

type stalled struct {
	sig   string    // the function names of the stack, top first
	since time.Time // when it was first seen at sig
	told  bool      // already logged with its stack
}

// StartStallWatch starts the stall watch if L8_STALLWATCH_SECONDS is set.
func StartStallWatch(alias string) {
	threshold, err := strconv.Atoi(os.Getenv("L8_STALLWATCH_SECONDS"))
	if err != nil || threshold <= 0 {
		return
	}
	match := defaultStallMatch
	if m := os.Getenv("L8_STALLWATCH_MATCH"); m != "" {
		match = strings.Split(m, ",")
	}
	fmt.Println("STALLWATCH ", alias, " started: threshold ", threshold, "s, every ", stallWatchInterval)
	go stallWatch(alias, time.Duration(threshold)*time.Second, match)
}

func stallWatch(alias string, threshold time.Duration, match []string) {
	seen := make(map[string]*stalled)
	buf := make([]byte, 16<<20)
	for {
		time.Sleep(stallWatchInterval)
		var n int
		for {
			n = runtime.Stack(buf, true)
			if n < len(buf) {
				break
			}
			buf = make([]byte, len(buf)*2)
		}
		now := time.Now()
		current := make(map[string]bool)
		// Stacks of the goroutines reported this round, grouped by sig.
		groups := make(map[string][]string)
		groupStack := make(map[string]string)
		groupOldest := make(map[string]time.Duration)
		total := 0
		for _, block := range bytes.Split(buf[:n], []byte("\n\n")) {
			total++
			text := string(block)
			if !matches(text, match) || matches(text, idleFrames) {
				continue
			}
			id, sig := goroutineIdAndSig(text)
			if id == "" {
				continue
			}
			current[id] = true
			s, ok := seen[id]
			if !ok || s.sig != sig {
				seen[id] = &stalled{sig: sig, since: now}
				continue
			}
			age := now.Sub(s.since)
			if age < threshold {
				continue
			}
			groups[sig] = append(groups[sig], id)
			if age > groupOldest[sig] {
				groupOldest[sig] = age
			}
			if !s.told {
				s.told = true
				if _, has := groupStack[sig]; !has {
					groupStack[sig] = text
				}
			}
		}
		for id := range seen {
			if !current[id] {
				delete(seen, id)
			}
		}
		if len(groups) == 0 {
			continue
		}
		sigs := make([]string, 0, len(groups))
		for sig := range groups {
			sigs = append(sigs, sig)
		}
		sort.Slice(sigs, func(i, j int) bool { return len(groups[sigs[i]]) > len(groups[sigs[j]]) })
		var out strings.Builder
		stuck := 0
		for _, sig := range sigs {
			stuck += len(groups[sig])
		}
		fmt.Fprintf(&out, "STALLWATCH %s %s: %d goroutines of the request path blocked > %s (of %d goroutines), %d places\n",
			alias, now.Format("15:04:05"), stuck, threshold, total, len(sigs))
		for _, sig := range sigs {
			fmt.Fprintf(&out, "STALLWATCH %s   %d blocked, oldest %s at: %s\n",
				alias, len(groups[sig]), groupOldest[sig].Truncate(time.Second), topFrames(sig, 4))
			if stack, has := groupStack[sig]; has {
				fmt.Fprintf(&out, "STALLWATCH %s   first-seen stack:\n%s\n", alias, stack)
			}
		}
		fmt.Print(out.String())
	}
}

func matches(text string, match []string) bool {
	for _, m := range match {
		if m != "" && strings.Contains(text, m) {
			return true
		}
	}
	return false
}

// goroutineIdAndSig returns the goroutine id from the header line
// ("goroutine 12 [select, 2 minutes]:") and the stack's function names.
func goroutineIdAndSig(text string) (string, string) {
	lines := strings.Split(text, "\n")
	if len(lines) == 0 || !strings.HasPrefix(lines[0], "goroutine ") {
		return "", ""
	}
	fields := strings.Fields(lines[0])
	if len(fields) < 2 {
		return "", ""
	}
	var sig strings.Builder
	for _, line := range lines[1:] {
		if line == "" || strings.HasPrefix(line, "\t") || strings.HasPrefix(line, "created by") {
			continue
		}
		if i := strings.LastIndex(line, "("); i > 0 {
			line = line[:i]
		}
		sig.WriteString(line)
		sig.WriteString(" <- ")
	}
	return fields[1], sig.String()
}

func topFrames(sig string, n int) string {
	frames := strings.Split(sig, " <- ")
	if len(frames) > n {
		frames = frames[:n]
	}
	return strings.TrimSuffix(strings.Join(frames, " <- "), " <- ")
}
