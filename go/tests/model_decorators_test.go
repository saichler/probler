/*
 * © 2025 Sharon Aicler (saichler@gmail.com)
 *
 * Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
 * You may obtain a copy of the License at:
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

package tests

import (
	"strings"
	"testing"

	"github.com/saichler/l8reflect/go/reflect/introspecting"
	"github.com/saichler/l8types/go/types/l8reflect"
	"github.com/saichler/l8utils/go/utils/registry"
	"github.com/saichler/probler/go/types"
)

// A Kubernetes Secret's values never reach the LLM in clear text: data and
// string_data are (l8reflect.aimask) fields, which the introspector gives the
// chat agent as the Aimask decorator of the Secret's node.
func TestSecretAimaskDecorator(t *testing.T) {
	in := introspecting.NewIntrospect(registry.NewRegistry())
	node, err := in.Inspect(&types.Secret{})
	if err != nil {
		t.Fatal(err)
	}
	fields, err := in.Fields(node, l8reflect.L8DecoratorType_Aimask)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(fields, ",") != "Data,StringData" {
		t.Fatalf("expected Data and StringData to be masked, got %v", fields)
	}
}
