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

package main

import (
	"net/http"
	_ "net/http/pprof"
	"os"

	"github.com/saichler/l8bus/go/overlay/vnet"
	common2 "github.com/saichler/probler/go/prob/common"
)

func main() {
	resources := common2.CreateResources("vnet-" + os.Getenv("HOSTNAME"))
	common2.StartStallWatch("vnet-" + os.Getenv("HOSTNAME"))
	net := vnet.NewVNet(resources)
	net.Start()
	resources.Logger().Info("vnet started!")

	// PPROF_ADDR (e.g. 127.0.0.1:6061) serves the Go profiler, for load tests.
	if addr := os.Getenv("PPROF_ADDR"); addr != "" {
		go func() {
			if err := http.ListenAndServe(addr, nil); err != nil {
				resources.Logger().Error("vnet: pprof: ", err.Error())
			}
		}()
	}

	common2.WaitForSignal(resources)
}
