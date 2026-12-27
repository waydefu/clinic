# THROWAWAY (W-20261227-slot-style-hang): what are the functions on the crash
# stack? The library has no symbols; its hardened C++ headers name the types.
import re
import gdb

inferior = gdb.selected_inferior()
OFFSETS = [0x4D56A6F, 0x4D55BDC, 0x4D57B68, 0x4449BBC, 0x3BE1B9E, 0x396CE73,
           0x396BD08, 0x394CAC4, 0x1C14E31, 0x4EDE48F, 0x4EDD4C9, 0x4EDD37A]


def text(address):
    try:
        raw = bytes(inferior.read_memory(address, 500))
    except gdb.error:
        return None
    raw = raw.split(b"\0")[0]
    if len(raw) >= 4 and all(32 <= c < 127 for c in raw):
        return raw.decode()
    return None


for offset in OFFSETS:
    print(f"== {offset:#x}")
    for start, count in ((offset - 0x500, 1100),):
        seen = []
        for line in gdb.execute(f"x/{count}i {start:#x}", to_string=True).splitlines():
            for found in re.findall(r"# (0x[0-9a-f]+)", line):
                word = text(int(found, 16))
                if word and word not in seen and "include/c++" not in word:
                    seen.append(word)
                    where = int(line.split()[0].rstrip(":"), 16) - offset
                    print(f"  {where:+#x} {word}")
    if offset in (0x4D56A6F, 0x4EDE48F):
        near = gdb.execute(f"x/90i {offset - 0x120:#x}", to_string=True)
        print("\n".join("     " + one.strip() for one in near.splitlines()))
