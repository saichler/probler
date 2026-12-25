# Elected leader routing: the leader tells the vnet that it is the leader

**Status: design by Sharon, plan written. Nothing is implemented.**

## 1. Goal
A "send to leader" message reaches the same service instance from every node: the one that won the election.

## 2. What is wrong today
On the live cluster the UI shows 20,012 of about 30,019 network devices. The other third is most likely in another inventory
instance (`probler-box` on node3).

| Gap | Where |
|---|---|
| G1: each vnet picks as leader the instance that **it** heard about first, by its own clock, so nodes can disagree | l8bus `vnet/Services.go`, `addService` and `serviceFor` |
| G2: `l8services` elects a leader but never tells the vnet | l8services `ServiceLeaderElection.go` |
| G3: a vnet that connects after the election would not learn the leader | Same |
| G4: two instances that both believe they are the leader do not resolve it. A heartbeat from another leader does not make one step down | l8services `handleLeaderHeartbeat` |
| G5: a message that is large enough to be split needs `GetLeader()` at the sender. A sender outside the service, such as the parser, does not know it, so the send fails with "No provider". Found by reading the code, not seen in the live logs that were checked | l8bus `vnic/SendAlgo.go`, `pickDestination` |

The inventory instances do not copy data to each other, so a wrong leader means missing devices, not only a slower path.

## 3. Design

### 3.1 The message
The existing `Service_Add` system message ("the service exists here") gets one new field in `L8ServiceData`: `bool leader = 4`.

| Message | What each vnet does |
|---|---|
| `leader = false` | Registers the instance, like today. **Never clears a leader** |
| `leader = true` | Registers the instance if needed, and makes it the only leader of that service and area |

### 3.2 Which instance the vnet picks
1. The elected leader, if one was announced and is still connected.
2. Otherwise the default: the earliest instance, like today.

When an instance disconnects, `removeService` also forgets it as the leader. The default applies until the next leader
announces itself.

### 3.3 When the leader sends it
- As soon as it wins the election.
- Again every 10 seconds, on the existing 2-second heartbeat timer, while it is the leader. This covers a vnet that
  connects or restarts later (G3).
- Once for **each service** in its group. The election uses the group name, but the vnet routes by service name.

It is only the system message. It does not also patch the health record, as `publishService` does.

### 3.4 Two leaders (G4)
If a leader gets a heartbeat or an announcement from an instance with a higher UUID, it steps down and follows it. If it comes from a lower
UUID, it answers with its own announcement. Otherwise two leaders would take turns every 10 seconds.

### 3.5 Split messages (G5)
For "send to leader", a sender that does not know the leader leaves the destination empty, and the vnet picks the leader for
each part, like it does for a small message. The other modes do not change.

## 4. Impact

| Repo | Change |
|---|---|
| l8types | One field in `system.proto`, and regenerated bindings with `proto/make-bindings.sh` |
| l8services | Send the leader message, step down |
| l8bus | Keep the leader per service and area, use it, forget it. Split messages |
| probler | No code change. New images |

**Every service that gets "send to leader" messages is affected**, in all the projects that use l8bus. Services with one instance see no
difference.

**Mixed versions:** an old vnet ignores the new field and keeps today's behavior. The split is fixed only when all the vnets
and the services run the new version.

**UI, desktop and mobile:** no change. The web server already sends requests to the leader (`Method = M_Leader` in l8web), so it will
follow the elected one.

## 5. Traceability

| Gap | Platform | Phase |
|---|---|---|
| G1, G3, G5 | Backend | 2 |
| G2, G3, G4 | Backend | 1 |
| Device and GPU counts are complete | Desktop | 4 |
| Device and GPU counts are complete | Mobile | 4 |

## 6. Phases

### Phase 1: l8types and l8services
- Add the field and regenerate the bindings.
- Send the leader message on winning and every 10 seconds, for each service in the group.
- Step down for a higher UUID.
- Tests: the message is sent once on winning and then repeated; a follower never sends it; each service of a group gets one; two leaders end
  up as one.

### Phase 2: l8bus
- `Services`: keep the leader, use it in `serviceFor`, forget it in `removeService`.
- `pickDestination`: section 3.5.
- Tests, with `-race`: `leader = false` after `leader = true` changes nothing; a new leader replaces the old one; removing the leader
  goes back to the default.

### Phase 3: Push and update
Commit and push l8types, then l8services, then l8bus. Re-vendor probler and rebuild **all** its images, because the vnet and the services
both need the change.

### Phase 4: End-to-end tests
KIND has one node and one vnet, so it cannot reproduce the split. The tests run 3 real vnets with real inventory services, in Go:

| Test | Checks |
|---|---|
| L1 | Services register in a **different order** on each vnet. Senders on all 3 vnets send devices "to leader". One inventory has all of them, and a read "from leader" from each vnet returns the full count. Must fail on today's code |
| L2 | The leader is killed. A new one is elected, and all 3 vnets send to it |
| L3 | A vnet restarts after the election. It sends to the elected leader within 15 seconds |
| L4 | A message large enough to be split, from a sender outside the service, reaches the leader |
| L5 | Two services in one group: both are routed to the group's leader |

Then on KIND, with Playwright: the network device and GPU counts equal the number of seeded targets, on **desktop and mobile**.

### Phase 5: Final verification on the live cluster
After Sharon deploys it, read only:
- Network Devices shows as many devices as there are `Up` network targets that answer, through each of the 3 nodes.
- New inventory traffic goes to one `probler-box` and one `probler-gpu`.

## 7. Limits
- For the first seconds after a start, before the election ends, nodes can still use different defaults. Later polls go to the leader and
  should fill the gap.
- A new leader starts with an empty or old inventory until the next polls fill it, like today.
- During a network split between nodes, each side has its own leader. They become one again when the nodes reconnect.
