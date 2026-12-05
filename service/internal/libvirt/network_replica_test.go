package libvirt

import (
	"context"
	"fmt"
	"io"
	"testing"

	"openkvm/internal/domain"
)

func TestRetireNetworkReplicaChecksIdentityAndLiveConnections(t *testing.T) {
	id := domain.NewID()
	for _, body := range []string{
		fmt.Sprintf("<network connections='1'><uuid>%s</uuid><name>openkvm-%s</name></network>", id, id),
		fmt.Sprintf("<network><uuid>%s</uuid><name>renamed</name></network>", id),
		fmt.Sprintf("<network><uuid>%s</uuid><name>openkvm-%s</name></network>", domain.NewID(), id),
	} {
		driver := New(t.TempDir(), func(_ context.Context, _ io.Reader, cmd string, args ...string) (string, error) {
			switch args[2] {
			case "net-list":
				return id, nil
			case "net-dumpxml":
				return body, nil
			default:
				t.Fatalf("unexpected mutation: %s %v", cmd, args)
				return "", nil
			}
		})
		if err := driver.RemoveNetworkReplica(context.Background(), id); err == nil {
			t.Fatal("retired a modified or in-use replica", body)
		}
	}
}
