package controlplane

import (
	"net/http"
	"slices"
	"time"

	"openkvm/internal/domain"
)

func (a *App) snapshot(w http.ResponseWriter, req *http.Request) error {
	var body struct {
		Name   string
		Format string `json:"image_format"`
	}
	if e := decode(w, req, &body); e != nil {
		return e
	}
	if !domain.ValidName(body.Name) {
		return problem(400, "invalid snapshot name")
	}
	if !domain.ValidDiskFormat(body.Format) {
		return problem(400, "unsupported snapshot image_format")
	}
	var img domain.Resource
	a.hostMu.Lock()
	defer a.hostMu.Unlock()
	if e := a.requireOffline(req); e != nil {
		return e
	}
	disk, e := a.sharedDisk()
	if e != nil {
		return e
	}
	e = a.access(req, domain.KindServer, true, func(st *domain.State, vm domain.Resource) error {
		if vm.Phase != domain.PhaseReady || st.References(vm.ID) {
			return problem(409, "server is busy")
		}
		img = domain.Resource{ID: domain.NewID(), Name: body.Name, ProjectID: vm.ProjectID, Kind: domain.KindImage, SourceServerID: vm.ID, Spec: domain.Spec{SizeBytes: int64(vm.Spec.DiskGiB) * domain.GiB}, Phase: domain.PhasePending, Operation: domain.OperationSnapshot, Created: time.Now().UTC()}
		img.NodeID = vm.Owner()
		img.Spec.ImageFormat = body.Format
		if domain.DiskFormat(body.Format) != "raw" {
			img.Spec.VirtualSizeBytes = img.Spec.SizeBytes
		}
		if img.Spec.SizeBytes > st.SharedAvailableBytes(disk) {
			return domain.Conflict("insufficient shared disk capacity")
		}
		st.Resources[img.ID] = img
		if !st.Usage(vm.ProjectID).Fits(st.Projects[vm.ProjectID].Quota) {
			return problem(409, "project quota exceeded")
		}
		return nil
	})
	if e == nil {
		a.jobs.Notify()
		reply(w, 202, img)
	}
	return e
}

func (a *App) requireOffline(req *http.Request) error {
	var vm domain.Resource
	if e := a.access(req, domain.KindServer, false, func(st *domain.State, r domain.Resource) error {
		if r.Phase != domain.PhaseReady || st.References(r.ID) {
			return problem(409, "server is busy")
		}
		vm = r
		return nil
	}); e != nil {
		return e
	}
	driver, e := a.owner(req.Context(), vm)
	if e != nil {
		return problem(503, "assigned KVM node unavailable")
	}
	state, e := driver.PowerState(req.Context(), vm.ID)
	if e != nil {
		return problem(503, "unable to read hypervisor state")
	}
	if state != "shut off" {
		return problem(409, "shut down the server first")
	}
	return nil
}

func (a *App) ejectISO(w http.ResponseWriter, req *http.Request) error {
	a.hostMu.Lock()
	defer a.hostMu.Unlock()
	if err := a.requireOffline(req); err != nil {
		return err
	}
	var out domain.Resource
	err := a.access(req, domain.KindServer, true, func(st *domain.State, vm domain.Resource) error {
		if vm.Spec.ImageFormat != "iso" || vm.Phase != domain.PhaseReady || st.References(vm.ID) {
			return problem(409, "an idle ISO-installed server is required")
		}
		vm.Operation, vm.Phase = domain.OperationEjectISO, domain.PhasePending
		st.Resources[vm.ID], out = vm, vm
		return nil
	})
	if err == nil {
		a.jobs.Notify()
		reply(w, 202, out)
	}
	return err
}

func (a *App) changeVolume(w http.ResponseWriter, req *http.Request) error {
	a.hostMu.Lock()
	defer a.hostMu.Unlock()
	if e := a.requireOffline(req); e != nil {
		return e
	}
	vid := req.PathValue("volume")
	var out domain.Resource
	e := a.access(req, domain.KindServer, true, func(st *domain.State, vm domain.Resource) error {
		if vm.Phase != domain.PhaseReady || st.References(vm.ID) {
			return problem(409, "server is busy")
		}
		v, e := st.Lookup(vm.ProjectID, domain.KindVolume, vid)
		if e != nil {
			return e
		}
		present := slices.Contains(vm.Spec.VolumeIDs, vid)
		if req.Method == "PUT" {
			if present {
				out = vm
				return nil
			}
			if len(vm.Spec.VolumeIDs) >= 24 || v.Phase != domain.PhaseReady || st.References(vid) {
				return problem(409, "volume unavailable")
			}
			vm.Operation = domain.OperationAttach
		} else {
			if !present {
				out = vm
				return nil
			}
			vm.Operation = domain.OperationDetach
		}
		vm.ChangeVolumeID = vid
		vm.Phase = domain.PhasePending
		st.Resources[vm.ID] = vm
		out = vm
		return nil
	})
	if e == nil {
		a.jobs.Notify()
		reply(w, 202, out)
	}
	return e
}
