# THROWAWAY (W-20261227-slot-style-hang): which DOM call was it in? The library
# has no symbols, but each binding names itself in the error it can throw.
import re
import gdb

inferior = gdb.selected_inferior()


def text(address):
    try:
        raw = bytes(inferior.read_memory(address, 80))
    except gdb.error:
        return None
    raw = raw.split(b"\0")[0]
    if len(raw) >= 4 and all(32 <= c < 127 for c in raw):
        return raw.decode()
    return None


def pointed(address):
    try:
        raw = bytes(inferior.read_memory(address, 8))
    except gdb.error:
        return None
    return text(int.from_bytes(raw, "little"))


frame = gdb.newest_frame()
pcs = []
while frame is not None and len(pcs) < 7:
    pcs.append(frame.pc())
    try:
        frame = frame.older()
    except gdb.error:
        break
base = None
for line in gdb.execute("info proc mappings", to_string=True).splitlines():
    if "libWPEWebKit" in line and base is None:
        base = int(line.split()[0], 16)
for number, pc in enumerate(pcs):
    print(f"FRAME {number} {pc:#x} offset {pc - base if base else 0:#x}")
    try:
        lines = gdb.execute(f"x/260i {pc:#x}", to_string=True).splitlines()
    except gdb.error as error:
        print("  ", error)
        continue
    if number == 0:
        print("\n".join("   " + one.strip() for one in lines[:6]))
    seen = []
    for one in lines:
        for found in re.findall(r"# (0x[0-9a-f]+)", one):
            address = int(found, 16)
            for word in (text(address), pointed(address)):
                if word and word not in seen:
                    seen.append(word)
    print("   strings:", " | ".join(seen[:40]))
print(gdb.execute("info registers rax rbx rcx rdx rsi rdi r12 r13 r14 r15", to_string=True))
