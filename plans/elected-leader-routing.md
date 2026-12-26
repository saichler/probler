# Elected leader routing: the leader tells the vnet that it is the leader

**Status: design by Sharon. Nothing is implemented.**

## 1. Problem
Each vnet picks the earliest service instance it knows as the leader. `l8services` elects a leader, but never tells the vnet. So the vnets can
send "to leader" messages to different instances.

## 2. Design
1. `l8services` sends the vnet "the service exists here", like today.
2. The vnet uses the earliest instance as the default leader, like today.
3. Once a leader is elected, the leader sends "the service exists here" with `leader` = true.
4. The vnet replaces the default leader with the elected one.

## 3. Changes

| Repo | Change |
|---|---|
| l8types | `L8ServiceData` in `system.proto`: new field `bool leader = 4`. Regenerate the bindings |
| l8services | `ServiceLeaderElection.go`: the instance that wins the election sends the `Service_Add` message with `leader` = true |
| l8bus | `vnet/Services.go`: `addService` keeps the elected leader, and `serviceFor` uses it for `M_Leader` |
| probler | No code change. Rebuild the images |
