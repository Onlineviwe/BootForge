const { contextBridge, ipcRenderer: ipc } = require('electron');
const inv = c => (...a) => ipc.invoke(c, ...a);
contextBridge.exposeInMainWorld('api', {
  admin: inv('admin'), drives: inv('drives'), pickIso: inv('pickIso'), pickFiles: inv('pickFiles'),
  open: inv('open'), isos: inv('isos'), resolve: inv('resolve'), download: inv('download'), flash: inv('flash'), restore: inv('restore'), detect: inv('detect'), flashWin: inv('flashWin'), ventoy: inv('ventoy'), addIsos: inv('addIsos'), ventoyGui: inv('ventoyGui'),
  on: (ch, fn) => ipc.on(ch, (_, d) => fn(d))
});
