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
	"fmt"
	"os"

	"github.com/saichler/l8bus/go/overlay/health"
	"github.com/saichler/l8bus/go/overlay/vnic"
	"github.com/saichler/l8collector/go/collector/common"
	"github.com/saichler/l8collector/go/collector/service"
	"github.com/saichler/l8pollaris/go/pollaris"
	"github.com/saichler/l8types/go/ifs"
	common2 "github.com/saichler/probler/go/prob/common"
)

func main() {
	common.SmoothFirstCollection = true
	res := common2.CreateResources("collector")
	// The Targets service gives targets to a collector by its replica number, so
	// without one it would poll nothing. "local" is for the demo, which runs one
	// collector and no StatefulSet.
	if len(os.Args) > 1 && os.Args[1] == "local" {
		res.SysConfig().Replica = "0"
	} else if err := health.SetReplicaFromHostname(res); err != nil {
		fmt.Println("probler-collector cannot start: " + err.Error())
		os.Exit(1)
	}
	ifs.SetNetworkMode(ifs.NETWORK_K8s)
	nic := vnic.NewVirtualNetworkInterface(res, nil)
	nic.Start()
	nic.WaitForConnection()

	//Activate pollaris
	pollaris.Activate(nic)

	//no need to activate with links id k8s as they are the same area for collection
	service.Activate(common2.NetworkDevice_Links_ID, nic)
	res.Logger().SetLogLevel(ifs.Error_Level)
	common2.WaitForSignal(res)
}
