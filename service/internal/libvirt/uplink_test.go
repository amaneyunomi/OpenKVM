package libvirt

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"
	"testing"

	"openkvm/internal/domain"
)

func TestGatewayUplinkConfiguration(t *testing.T) {
	pool := &domain.FloatingPool{Chassis: "a,b"}
	const a = `{"chassis":"a","interface":"eno1"}`
	const b = `{"chassis":"b","interface":"eno2","ssh_host":"gateway-2"}`
	targets, err := ParseGatewayUplinks("["+b+","+a+"]", pool)
	if err != nil || targets[0].Chassis != "a" || targets[1].SSHHost != "gateway-2" {
		t.Fatal(targets, err)
	}
	for _, raw := range []string{"null", "[]", "[" + a + "]", "[" + a + "," + a + "]", "[" + a + "," + b + "]{}", strings.Replace("["+a+","+b+"]", "eno1", "../nic", 1), strings.Replace("["+a+","+b+"]", "gateway-2", "-oProxyCommand=x", 1)} {
		if _, err := ParseGatewayUplinks(raw, pool); err == nil {
			t.Fatal("accepted", raw)
		}
	}
	if _, err := ParseGatewayUplinks("["+a+","+b+"]", nil); err == nil {
		t.Fatal("accepted probes without an upstream")
	}
	if targets, err := ParseGatewayUplinks("", nil); err != nil || targets != nil {
		t.Fatal(targets, err)
	}
}

func TestAuditGatewayPortsAfterGroupRecreation(t *testing.T) {
	network := domain.NewID()
	router, port := "openkvm-gw-"+network, "gw-public-"+network
	group, previous, portID := domain.NewID(), domain.NewID(), domain.NewID()
	lookup, state := group, portID+"\n["+previous+"]\n[]"
	var writes int
	run := func(_ context.Context, _ io.Reader, cmd string, args ...string) (string, error) {
		switch {
		case cmd != "ovn-nbctl":
			t.Fatal(cmd)
		case slices.Contains(args, "HA_Chassis_Group"):
			return lookup, nil
		case slices.Contains(args, "get"):
			return state, nil
		default:
			var tx nbTransaction
			setMonitoredPlacement(&tx, router, port, group)
			if !slices.Equal(args[3:], []string(tx)) {
				t.Fatalf("unexpected repair commands %v", args)
			}
			state = portID + "\n[" + group + "]\n[]"
			writes++
		}
		return "", nil
	}
	h := New("", run).WithOVN("unix:/nb").WithFloatingPool(&domain.FloatingPool{Physnet: "public"})
	check := func(wantWrites int) {
		t.Helper()
		if err := h.AuditGatewayPlacements(t.Context(), []string{network}); err != nil || writes != wantWrites {
			t.Fatal(writes, err)
		}
	}
	check(1) // superseded group
	check(1)
	state = portID + "\n[]\n[]\ncompute-a"
	check(2) // static centralized routing
	state = portID + "\n[" + group + "]\n[" + domain.NewID() + "]"
	check(3) // stale gateway_chassis references
	state = ""
	check(3) // last binding removed while the audit was in progress
	lookup = ""
	state = portID + "\n[]\n[]"
	check(3) // wait for health monitor to recreate a deleted group
}

func TestGatewayUplinkTransitions(t *testing.T) {
	offline := map[string]bool{}
	failWrite := false
	failRead := false
	var writes []string
	var members []string
	var priorities []int
	memberID := func(i int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", i+1) }
	run := func(ctx context.Context, in io.Reader, cmd string, args ...string) (string, error) {
		switch cmd {
		case "sh", "ssh":
			if offline[args[len(args)-4]] {
				return "", errors.New("uplink unavailable")
			}
			return "SSH banner\nOPENKVM_UPLINK=reachable", nil
		case "ovn-nbctl":
			if slices.Contains(args, "get") {
				if failRead {
					return "", errors.New("northbound unavailable")
				}
				if slices.Contains(args, "HA_Chassis_Group") {
					if members == nil {
						return "", nil
					}
					var ids []string
					for i := range members {
						ids = append(ids, memberID(i))
					}
					return "[" + strings.Join(ids, ", ") + "]", nil
				}
				var fields []string
				for i := range members {
					if !slices.Contains(args, memberID(i)) {
						return "", errors.New("missing member in get request")
					}
					fields = append(fields, strconv.Quote(members[i]), strconv.Itoa(priorities[i]))
				}
				return strings.Join(fields, "\n"), nil
			}
			var names []string
			var ranks []int
			for _, arg := range args {
				if name, ok := strings.CutPrefix(arg, "chassis_name="); ok {
					names = append(names, name)
				}
				if priority, ok := strings.CutPrefix(arg, "priority="); ok {
					rank, err := strconv.Atoi(priority)
					if err != nil {
						return "", err
					}
					ranks = append(ranks, rank)
				}
			}
			writes = append(writes, strings.Join(names, ","))
			if failWrite {
				return "", errors.New("southbound timeout")
			}
			members, priorities = names, ranks
		}
		return "", nil
	}
	pool, err := domain.ParseFloatingPool("198.51.100.96/28", "198.51.100.1/24", "public", "a,b")
	if err != nil {
		t.Fatal(err)
	}
	h := New("", run).WithOVN("unix:/nb").WithFloatingPool(pool).WithGatewayUplinks([]GatewayUplink{{Chassis: "a", Interface: "eno1"}, {Chassis: "b", Interface: "eno2", SSHHost: "gateway-2"}})
	m := uplinkMonitor{host: h, samples: make([]uplinkSample, 2)}
	check := func() { m.check(t.Context()) }
	check()
	check()
	// The primary's second failure coincides with the standby's first one.
	// Do not promote a successor that failed the current round.
	offline["a"] = true
	check()
	offline["b"] = true
	check()
	check()
	offline["a"], offline["b"] = false, false
	check()
	check()
	offline["a"] = true
	check() // A single lost probe must not move the gateway.
	offline["a"] = false
	check()
	offline["a"] = true
	check()
	failWrite = true
	check()
	failWrite = false
	check() // Retry the failed transaction even without a new health transition.
	offline["b"] = true
	check()
	check() // No healthy alternative: retain the last group.
	offline["a"] = false
	check()
	check()
	offline["b"] = false
	check()
	check()
	if !slices.Equal(writes, []string{"a,b", "b", "b", "a", "a,b"}) {
		t.Fatal("unexpected gateway publications", writes)
	}
	// A restored NB snapshot can have obsolete priorities, or include a
	// failed primary. Both must heal even as probe results stay unchanged.
	priorities = []int{1, 2}
	check()
	if !slices.Equal(priorities, []int{2, 1}) {
		t.Fatal("gateway priority drift", priorities)
	}
	offline["a"] = true
	check()
	check()
	members, priorities = []string{"a", "b"}, []int{2, 1}
	failRead = true
	before := len(writes)
	check()
	if len(writes) != before {
		t.Fatal("wrote gateway state after a failed read")
	}
	failRead = false
	check()
	check()
	if !slices.Equal(members, []string{"b"}) || len(writes) != before+1 {
		t.Fatal("drift was not corrected exactly once", writes)
	}
	members = nil
	check()
	if !slices.Equal(members, []string{"b"}) {
		t.Fatal("missing group was not restored with healthy candidates", members)
	}
}
