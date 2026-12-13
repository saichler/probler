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

// probler-chat: a chat instance (l8ai, area 81) -- the single writer of the
// conversations the router assigns to it. SIGTERM flushes to chat-orm and
// releases its conversations to the router.
//
// Its replica number comes from the pod's hostname. It saves and loads its
// messages in ChatMsgDb area <replica number>, on the chat-orm replica with the
// same number.
package main

import (
	"fmt"
	"os"

	"github.com/saichler/l8ai/go/ai/chat"
	aicommon "github.com/saichler/l8ai/go/ai/common"
	"github.com/saichler/l8bus/go/overlay/health"
	"github.com/saichler/l8bus/go/overlay/vnic"
	"github.com/saichler/l8types/go/ifs"
	"github.com/saichler/probler/go/prob/common"
)

func main() {
	// Without a replica number, the pod stops before it joins the vnet.
	replica, err := aicommon.HostReplica()
	if err != nil {
		fmt.Println("probler-chat cannot start: " + err.Error())
		os.Exit(1)
	}
	res := common.CreateResources(aicommon.ReplicaAlias("chat", replica))
	common.StartStallWatch(aicommon.ReplicaAlias("chat", replica))
	if err = health.SetReplicaFromHostname(res); err != nil {
		fmt.Println("probler-chat cannot start: " + err.Error())
		os.Exit(1)
	}
	ifs.SetNetworkMode(ifs.NETWORK_K8s)
	nic := vnic.NewVirtualNetworkInterface(res, nil)
	nic.Start()
	nic.WaitForConnection()

	instance := chat.ActivateChat(nil, nic)
	if err := chat.MarkReady(); err != nil {
		res.Logger().Error("chat: cannot mark the pod ready: ", err.Error())
	}

	res.Logger().Info("chat instance activated")
	common.WaitForSignal(res)
	instance.Shutdown()
}
