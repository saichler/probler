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
	"math/rand/v2"
	"os"
	"strings"
)

// Script is one simulated session: the turns a user sends Tanto in order.
type Script struct {
	ID    string
	Turns []string
}

type catalogFile struct {
	Messages []struct {
		ID     string              `json:"id"`
		Params map[string][]string `json:"params"`
		Turns  []string            `json:"turns"`
	} `json:"messages"`
}

// singleShots are one-turn sessions that force a reply flavor, for a mix of
// short answers, long answers and tool calls next to the conversations.
var singleShots = []Script{
	{ID: "data_query", Turns: []string{"#sim:data_query How many network devices are down right now, grouped by site?"}},
	{ID: "report_file", Turns: []string{"#sim:report_file Write a weekly availability report for the core routers."}},
	{ID: "csv_generate", Turns: []string{"#sim:csv_generate Give me a CSV of the GPU servers with their GPU count and driver version."}},
	{ID: "qa_chat", Turns: []string{"#sim:qa_chat What is the difference between OSPF and BGP?"}},
	{ID: "code_review", Turns: []string{"#sim:code_review Review this script that restarts the collector pods."}},
}

// LoadScripts reads the multi-turn conversations of the llmsim catalog
// (scenarios/catalog/conversation.json). Without a catalog only the
// single-shot scripts are used.
func LoadScripts(path string) ([]catalogScript, error) {
	if path == "" {
		return nil, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cf catalogFile
	if err := json.Unmarshal(data, &cf); err != nil {
		return nil, fmt.Errorf("catalog %s: %w", path, err)
	}
	out := make([]catalogScript, 0, len(cf.Messages))
	for _, m := range cf.Messages {
		if len(m.Turns) > 0 {
			out = append(out, catalogScript{id: m.ID, params: m.Params, turns: m.Turns})
		}
	}
	return out, nil
}

type catalogScript struct {
	id     string
	params map[string][]string
	turns  []string
}

// pick returns the next script: conversations most of the time, a single
// shot otherwise. Catalog parameters ({{site}}) get one value per session.
func pick(r *rand.Rand, catalog []catalogScript, singleShotPct int) Script {
	if len(catalog) == 0 || r.IntN(100) < singleShotPct {
		return singleShots[r.IntN(len(singleShots))]
	}
	return pickCatalog(r, catalog)
}

// pickCatalog returns a catalog script with its parameters filled in.
func pickCatalog(r *rand.Rand, catalog []catalogScript) Script {
	c := catalog[r.IntN(len(catalog))]
	values := map[string]string{}
	for k, vs := range c.params {
		if len(vs) > 0 {
			values[k] = vs[r.IntN(len(vs))]
		}
	}
	turns := make([]string, len(c.turns))
	for i, t := range c.turns {
		for k, v := range values {
			t = strings.ReplaceAll(t, "{{"+k+"}}", v)
		}
		turns[i] = t
	}
	return Script{ID: c.id, Turns: turns}
}
