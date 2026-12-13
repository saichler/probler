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

// probler-chat-orm: the chat persistence services (l8ai) of one chat-orm
// replica, on this pod's own postgres database <ChatStoreConfig.Name>_<NN>.
// Conversations, groups and statuses are saved on every replica (area 81);
// messages only on this replica, in ChatMsgDb area <NN>, which the chat replica
// with the same number uses.
package main

import (
	"fmt"
	"os"

	aicommon "github.com/saichler/l8ai/go/ai/common"
	"github.com/saichler/l8ai/go/ai/orm"
	"github.com/saichler/l8bus/go/overlay/health"
	"github.com/saichler/l8bus/go/overlay/vnic"
	"github.com/saichler/l8types/go/ifs"
	"github.com/saichler/probler/go/prob/common"
)

func main() {
	// The replica number comes from the pod's hostname. Without it, the pod
	// stops before it joins the vnet or starts Postgres.
	replica, err := aicommon.HostReplica()
	if err != nil {
		fmt.Println("probler-chat-orm cannot start: " + err.Error())
		os.Exit(1)
	}
	res := common.CreateResources(aicommon.ReplicaAlias("chat-orm", replica))
	common.StartStallWatch(aicommon.ReplicaAlias("chat-orm", replica))
	if err = health.SetReplicaFromHostname(res); err != nil {
		fmt.Println("probler-chat-orm cannot start: " + err.Error())
		os.Exit(1)
	}
	ifs.SetNetworkMode(ifs.NETWORK_K8s)
	nic := vnic.NewVirtualNetworkInterface(res, nil)
	nic.Start()
	nic.WaitForConnection()

	orm.StartReplica(nic)

	res.Logger().Info("chat orm activated")
	common.WaitForSignal(res)
}
