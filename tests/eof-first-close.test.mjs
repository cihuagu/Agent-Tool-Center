import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createManager, requestManager } from '../src/multi-chat-manager.mjs';

for (const [type, source, actions] of [
  ['MultiChatWindow', 'src/MultiChatWindow.cs', ['system']],
  ['AgentStatusWindow', 'src/status-window/AgentStatusWindow.cs', ['button', 'system']]
]) test(`EOF first: ${type} controlled native and manager integration`, { skip: process.platform !== 'win32' }, async () => {
  let compiler;
  for (const framework of ['Framework64', 'Framework']) {
    const candidate = path.join(process.env.SystemRoot, 'Microsoft.NET', framework, 'v4.0.30319/csc.exe');
    try { await access(candidate); compiler = candidate; break; } catch {}
  }
  assert.ok(compiler);
  const directory = await mkdtemp(path.resolve('.cache/owned-eof-first-'));
  const probe = path.join(directory, 'Probe.cs'), exe = path.join(directory, 'Probe.exe');
  await writeFile(probe, `
using System;
using System.IO;
using System.Reflection;
using System.Windows.Forms;
internal static class Probe {
 static BindingFlags P = BindingFlags.NonPublic | BindingFlags.Instance;
 static void Check(bool ok, string label) { if (!ok) throw new Exception(label); }
 static void Eof(Form f) {
   object returned = typeof(${type}).GetMethod("ReadInput", P).Invoke(f, null);
   Check(returned == null, "actual void ReadInput returned after stdin EOF");
   Check(!f.IsDisposed, "queued internal Close has not run");
 }
 static void User(Form f, string action) {
   if (action == "button") {
     Button button = (Button)typeof(${type}).GetField("closeWindow", P).GetValue(f);
     typeof(Button).GetMethod("OnClick", P).Invoke(button, new object[] { EventArgs.Empty });
   } else {
     object[] args = { Message.Create(f.Handle, 0x112, new IntPtr(0xF060), IntPtr.Zero) };
     typeof(${type}).GetMethod("WndProc", P).Invoke(f, args);
   }
 }
 static Form New() { Form f = (Form)Activator.CreateInstance(typeof(${type}), true); IntPtr h = f.Handle; return f; }
 [STAThread] static int Main(string[] args) {
   try {
     TextWriter output = Console.Out; StringWriter signals = new StringWriter(); Console.SetOut(signals);
     using(Form f = New()) { Eof(f); Application.DoEvents(); Check(f.IsDisposed, "internal Close released"); }
     Check(signals.ToString() == "", "EOF alone must not signal intent");
     using(Form f = New()) {
       Eof(f);
       FormClosingEventHandler cancel = delegate(object sender, FormClosingEventArgs e) { e.Cancel = true; };
       f.FormClosing += cancel; User(f, args[0]); Check(!f.IsDisposed, "user close canceled");
       f.FormClosing -= cancel; Application.DoEvents(); Check(f.IsDisposed, "queued internal Close runs after cancellation");
     }
     Check(signals.ToString() == "", "canceled intent cleared before internal Close");
     using(Form f = New()) { Eof(f); User(f, args[0]); Check(f.IsDisposed, "user closes before queue release"); Application.DoEvents(); }
     Check(signals.ToString().Trim() == "ATC_WINDOW_USER_CLOSED_V1", "EOF-first user close must emit exactly one genuine marker");
     Console.SetOut(output); Console.Write(signals.ToString()); return 0;
   } catch(Exception e) { Console.Error.WriteLine(e); return 1; }
 }
}`);
  const compiled = spawnSync(compiler, ['/nologo', '/target:exe', '/main:Probe', '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll', `/out:${exe}`, path.resolve(source), probe], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
  for (const action of actions) {
    const run = spawnSync(exe, [action], { input: '', encoding: 'utf8', windowsHide: true, timeout: 10000 });
    await writeFile(path.join(directory, `${action}.log`), run.stdout + run.stderr);
    assert.equal(run.status, 0, `${action}: ${run.error?.message ?? run.stdout + run.stderr}`);
    assert.equal(run.stdout.trim(), 'ATC_WINDOW_USER_CLOSED_V1');
    // Controlled integration: the native marker drives the production manager callback.
    const endpoint = `\\\\.\\pipe\\atc-eof-first-${randomUUID()}`;
    let options, factories = 0;
    const manager = createManager({ endpoint, rendererFactory: async input => {
      options = input; factories++;
      return { write() {}, async close() { return { cleanupFailed: false }; } };
    } });
    try {
      await manager.start();
      if (run.stdout.trim() === 'ATC_WINDOW_USER_CLOSED_V1') options.onUserClose();
      options.onClose();
      await manager.close();
      for (const op of ['ping', 'display']) await assert.rejects(requestManager({ op }, { endpoint, timeoutMs: 100 }));
      await assert.rejects(manager.start());
      await new Promise(resolve => setTimeout(resolve, 1100));
      assert.equal(factories, 1, 'heartbeat/reconnection cannot recreate a closed window');
    } finally { await manager.close(); }
  }
});
