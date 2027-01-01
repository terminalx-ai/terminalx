"""Compatibility entry point for the unmodified Legacy AT-SPI runtime.

libatspi's introspection bindings expose get_editable_text_iface(), while some
versions lack the is_editable_text() convenience method Legacy calls. Add only
that missing predicate and adapt key synthesis for older X11 registries.
The vendor runtime, rendering, and modifier-chord delivery stay unchanged.
This file is embedded in the Rust bridge and executed with python3 -c.
"""
import ast
import contextlib
import importlib.util
import io
import json
import os
import runpy
import shutil
import subprocess
import sys
import tempfile


def install_compatibility(accessible_type):
    if not hasattr(accessible_type, "is_editable_text"):
        def is_editable_text(node):
            return node.get_editable_text_iface() is not None
        accessible_type.is_editable_text = is_editable_text


def install_keyboard_compatibility(atspi, wayland, xdotool=None, key_name=None):
    original = atspi.generate_keyboard_event

    def generate(keyval, keystring, synth_type):
        if synth_type == atspi.KeySynthType.STRING and not wayland:
            if xdotool:
                # Keep text out of argv, including secrets explicitly requested
                # by the user. xdotool owns the entire closed input sequence.
                subprocess.run([xdotool, "type", "--clearmodifiers", "--delay", "1", "--file", "-"],
                               input=keystring, text=True, check=True, timeout=20)
                return True
            # Old registryd releases cannot synthesize composed strings on X11.
            # Emit closed symbolic key events, with no fallback replay that
            # could duplicate a partially delivered string.
            for character in keystring:
                codepoint = ord(character)
                keysym = {"\n": 0xff0d, "\r": 0xff0d, "\t": 0xff09}.get(
                    character, codepoint if codepoint <= 0xff else 0x1000000 | codepoint)
                if original(keysym, None, atspi.KeySynthType.SYM) is False:
                    raise RuntimeError("keyboard synthesis failed")
            return True
        if synth_type == atspi.KeySynthType.PRESSRELEASE:
            if xdotool and not wayland and key_name:
                name = key_name(keyval)
                if name:
                    subprocess.run([xdotool, "key", "--clearmodifiers", name], check=True, timeout=5)
                    return True
            # Legacy passes GDK keysyms here, not X11 hardware keycodes.
            synth_type = atspi.KeySynthType.SYM
        result = original(keyval, keystring, synth_type)
        if result is False:
            raise RuntimeError("keyboard synthesis failed")
        return result

    atspi.generate_keyboard_event = generate


def _install_atspi_compatibility():
    try:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
    except (ImportError, ValueError):
        # Let the runtime report its original dependency error. Overrides and
        # fake bridge scripts may not use AT-SPI at all.
        return
    install_compatibility(Atspi.Accessible)
    wayland = os.environ.get("XDG_SESSION_TYPE", "").lower() == "wayland" or bool(os.environ.get("WAYLAND_DISPLAY"))
    def key_name(keyval):
        gi.require_version("Gdk", "3.0")
        from gi.repository import Gdk
        return Gdk.keyval_name(keyval)
    install_keyboard_compatibility(Atspi, wayland, shutil.which("xdotool"), key_name)


def _script_has_run_operation(script_path):
    try:
        with open(script_path, "r", encoding="utf-8") as handle:
            tree = ast.parse(handle.read(), filename=script_path)
    except Exception:
        return False
    return any(
        isinstance(node, ast.FunctionDef) and node.name == "run_operation"
        for node in tree.body
    )


def _write_ndjson(proto_out, payload):
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8") + b"\n"
    proto_out.write(encoded)


def _run_module_worker(script_path, in_stream, proto_out):
    spec = importlib.util.spec_from_file_location("terminalx_computer_use_runtime", script_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"failed to load desktop provider script: {script_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    ensure_bus = getattr(module, "ensure_desktop_bus", None)
    run_op = module.run_operation

    for raw_line in in_stream:
        line = raw_line.strip()
        if not line:
            continue
        try:
            operation = json.loads(line.decode("utf-8"))
            if callable(ensure_bus):
                ensure_bus()
            result = run_op(operation)
        except Exception as exc:
            result = {"ok": False, "error": str(exc)}
        try:
            _write_ndjson(proto_out, result)
        except BrokenPipeError:
            break


def _run_legacy_script_worker(script_path, in_stream, proto_out):
    for raw_line in in_stream:
        line = raw_line.strip()
        if not line:
            continue
        temp_dir = tempfile.mkdtemp(prefix="tx-cu-w-")
        try:
            if os.name != "nt":
                os.chmod(temp_dir, 0o700)
            op_path = os.path.join(temp_dir, "op.json")
            fd = os.open(op_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(line)
            except Exception:
                try:
                    os.close(fd)
                except OSError:
                    pass
                raise
            captured = io.StringIO()
            sys.argv = [script_path, op_path]
            try:
                with contextlib.redirect_stdout(captured):
                    runpy.run_path(script_path, run_name="__main__")
            except SystemExit as exc:
                code = exc.code if isinstance(exc.code, int) else (1 if exc.code else 0)
                if code != 0:
                    sys.stderr.flush()
                    sys.exit(code)
            except Exception as exc:
                _write_ndjson(proto_out, {"ok": False, "error": str(exc)})
                continue
            output = captured.getvalue().strip().replace("\r", " ").replace("\n", " ")
            try:
                proto_out.write(output.encode("utf-8") + b"\n")
            except BrokenPipeError:
                break
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)


def run_worker(script_path, in_stream=None, proto_out=None):
    owned_proto = False
    if proto_out is None:
        # Preserve the real protocol pipe fd and redirect fd 1 -> stderr so stray
        # C/GTK/AT-SPI prints can never corrupt NDJSON framing on stdout.
        proto_fd = os.dup(1)
        os.dup2(2, 1)
        proto_out = os.fdopen(proto_fd, "wb", buffering=0)
        sys.stdout = sys.stderr
        owned_proto = True
    if in_stream is None:
        in_stream = sys.stdin.buffer
    try:
        if _script_has_run_operation(script_path):
            _run_module_worker(script_path, in_stream, proto_out)
        else:
            _run_legacy_script_worker(script_path, in_stream, proto_out)
    except Exception as exc:
        sys.stderr.write(f"{type(exc).__name__}: {exc}\n")
        sys.stderr.flush()
        sys.exit(1)
    finally:
        if owned_proto:
            try:
                proto_out.close()
            except OSError:
                pass


def main():
    _install_atspi_compatibility()
    args = sys.argv[1:]
    if len(args) >= 2 and args[0] == "--worker":
        run_worker(args[1])
        return
    sys.argv = args
    runpy.run_path(sys.argv[0], run_name="__main__")


if __name__ == "__main__":
    main()
