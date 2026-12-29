import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'terminalx-media-check-'));
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', timeout: 180_000 });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${command} failed (${result.status})`);
}
try {
  const video = join(temporary, 'fixture.mp4');
  const tail = join(temporary, 'tail.mp4');
  const check = join(temporary, 'player-check');
  run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-t', '90', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4M', '-movflags', '+faststart', video]);
  run('swiftc', ['mobile/modules/tx-media/ios/MediaCache.swift', 'mobile/scripts/media-stream/main.swift', '-o', check]);
  run(check, [video, join(temporary, 'cache')]);
  run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', video, '-c', 'copy', tail]);
  run(check, [tail, join(temporary, 'tail-cache')]);
} finally { rmSync(temporary, { recursive: true, force: true }); }
