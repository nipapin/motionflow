# CEP device diagnostics

Packages administrators can open Profile → Packages → author → Users → Devices → Device diagnostics. For Odin, open the account and expand Active CEP devices. Select Premiere Pro, After Effects or Either app. Click Request report once. The result appears on the same device card. An open card refreshes every 15 seconds while waiting.

Panels check at startup, on reconnect and every 90 seconds while signed in. A ticket is valid for one day. The requested host must match, and only the authenticated device can answer. A second request waits for the pending one to finish or expire. After a successful reply, wait one minute before issuing another request.

The new snapshots contain versions, platform, architecture, RAM, aggregate Adobe call timings and counts, and normalized CaptionNative GPU status. The playhead metric measures the round trip of existing getCurrentTime calls. It cannot measure playback FPS or prove the displayed text matches the playhead. Metal notices are scoped to the latest process in the bounded log tail. CUDA notices start at the last registration. The native plugin records each distinct reason once per process. Check log age before attributing an error to the current session.

An unexpected error or newly observed native render error sends a separate snapshot. Only the category and a fixed failure class are included. The existing detailed support notification pipeline is independent. A stats request never posts a support alert. Users can turn off performance statistics under Support & diagnostics.

## Storage and access

* Spunkram and Gal call GET and POST /api/cep/support/stats on Motionflow. Bearer verification binds the device, account and client. The MySQL table cep_device_stats is initialized on first use. A matching DDL is provided in db/migrations.
* Odin uses the same path on odin-pro.com. The protected Motionflow admin route forwards Odin requests through its existing management credentials. The device state stays on Odin.
* /api/admin/cep-stats requires a packages administrator, exact device owner and author. POST additionally checks the origin and accepts a fixed host selection. There is no remote script, path, arbitrary log or upload target.
* The latest requested report and five most recent error reports remain visible for seven days. The services discard expired snapshots on writes and periodically purge inactive rows. A request can be pending if the panel is closed, out of date, signed out, blocked by the network or diagnostics are disabled.
