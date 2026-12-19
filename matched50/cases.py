"""Independent two-byte reference functions and candidate expressions.

x and y range over unsigned bytes. Each named boundary grid selects two
values per operand. The last pair is a one-site source mutation. The
reference functions and grids are never replaced for a mutant.
"""
from dataclasses import dataclass
from typing import Callable


@dataclass(frozen=True)
class Case:
    name: str
    grid: tuple
    reference: Callable[[int, int], int]
    expression: str
    edit: tuple


ARITHMETIC = [
    Case('midpoint', (1, 254, 2, 255), lambda x,y: (x+y) >> 1,
         '(x + y) // 2', ('x + y', 'x + y + 1')),
    Case('capped_sum', (5, 200, 30, 90), lambda x,y: min(255, x+y),
         '255 if x + y > 255 else x + y', ('255 if', '254 if')),
    Case('sat_sub', (0, 90, 3, 90), lambda x,y: max(x-y, 0),
         'x - y if x >= y else 0', ('else 0', 'else 1')),
    Case('distance', (2, 200, 6, 200), lambda x,y: abs(x-y),
         'x - y if x >= y else y - x', ('y - x', 'y - x + 1')),
    Case('ceiling_pages', (0, 32, 0, 1), lambda x,y: -(-(x+y)//32),
         '(x + y + 31) // 32', ('31','30')),
    Case('weighted_mix', (1, 100, 3, 255), lambda x,y: x + (y-x)//4,
         '(x * 3 + y) // 4', ('* 3', '* 2')),
    Case('percent_rounded', (1, 100, 49, 50), lambda x,y: divmod(x*y, 100)[0] + int(x*y % 100 >= 50),
         '(x * y + 50) // 100', ('+ 50','+ 49')),
    Case('cycle_advance', (0, 59, 1, 60), lambda x,y: (x+y)-60*((x+y)//60),
         '(x + y) % 60', ('% 60','% 59')),
    Case('pack_big_endian', (0, 255, 1, 128), lambda x,y: int.from_bytes(bytes([x,y]),'big'),
         '256 * x + y', ('256','255')),
    Case('next_multiple', (0, 8, 0, 1), lambda x,y: ((x+y+7) & ~7),
         '((x + y + 7) // 8) * 8', ('+ 7','+ 8')),
]

BOUNDS = [
    Case('index_or_sentinel', (7, 8, 8, 9), lambda x,y: x if x in range(y) else 256,
         'x if x < y else 256', ('<','<=')),
    Case('remaining_tail', (15, 16, 15, 17), lambda x,y: len(range(x,y)),
         'y - x if x < y else 0', ('y - x','y - x + 1')),
    Case('slice_fits', (0, 60, 4, 5), lambda x,y: int(64-x >= y),
         '1 if x + y <= 64 else 0', ('<=','<')),
    Case('two_byte_read', (6, 7, 8, 9), lambda x,y: int(x+1 in range(y)),
         '1 if x + 2 <= y else 0', ('+ 2','+ 1')),
    Case('matrix_cell', (1, 2, 7, 8), lambda x,y: x*8+y if y in range(8) else 2048,
         'x * 8 + y if y < 8 else 2048', ('< 8','<= 8')),
    Case('allocation_budget', (8, 9, 16, 17), lambda x,y: int(8*x <= 80-y),
         '1 if 8 * x + y <= 80 else 0', ('80','79')),
    Case('last_byte', (0, 7, 0, 1), lambda x,y: range(x,x+y)[-1] if y else 512,
         '512 if y == 0 else x + y - 1', ('- 1','- 0')),
    Case('ring_position', (0, 15, 0, 1), lambda x,y: (x+y)&15,
         '(x + y) % 16', ('% 16','% 15')),
    Case('copy_length', (10, 80, 32, 90), lambda x,y: min(x,y,64),
         '(x if x < y else y) if x < 64 else (y if y < 64 else 64)', ('else 64','else 63')),
    Case('bitmap_slot', (0, 15, 7, 8), lambda x,y: (x << 3) | (y & 7),
         'x * 8 + y % 8', ('% 8','% 9')),
]

PARSERS = [
    Case('decimal_digit', (47, 48, 57, 58), lambda x,y: int(chr(x).isascii() and chr(x).isdigit()) + int(chr(y).isascii() and chr(y).isdigit()),
         '(0 if x < 48 else (1 if x <= 57 else 0)) + (0 if y < 48 else (1 if y <= 57 else 0))', ('x < 48','x <= 48')),
    Case('length_prefix', (3, 4, 4, 5), lambda x,y: 1+x if x+1 <= y else 0,
         'x + 1 if x < y else 0', ('x < y','x <= y')),
    Case('ascii_casefold', (65, 91, 0, 1), lambda x,y: bytes([x]).lower()[0] if y==1 else x,
         '(x if x < 65 else (x + 32 if x < 91 else x)) if y == 1 else x', ('x < 91','x <= 91')),
    Case('hex_pair', (10, 16, 15, 16), lambda x,y: int(format(x,'x')+format(y,'x'),16) if max(x,y)<16 else 256,
         '256 if x >= 16 else (256 if y >= 16 else 16 * x + y)', ('y >= 16','y > 16')),
    Case('two_octet_length', (1, 128, 1, 255), lambda x,y: (x & 127) | ((y & 127)<<7),
         'x % 128 + 128 * (y % 128)', ('128 *','127 *')),
    Case('line_ending', (12, 13, 10, 11), lambda x,y: int(bytes([x,y])==b"\r\n"),
         '(1 if y == 10 else 0) if x == 13 else 0', ('== 13','== 12')),
    Case('continuation_byte', (127, 128, 191, 192), lambda x,y: int(x>>6==2)+int(y>>6==2),
         '(1 if x // 64 == 2 else 0) + (1 if y // 64 == 2 else 0)', ('y // 64','y // 65')),
    Case('version_pair', (16, 31, 0, 15), lambda x,y: (x>>4)*16+(y&15),
         'x // 16 * 16 + y % 16', ('y % 16','y % 15')),
    Case('checksum_byte', (0, 255, 1, 255), lambda x,y: (x+y)&255,
         '(x + y) % 256', ('256','255')),
    Case('field_separator', (44, 59, 0, 1), lambda x,y: int(x == (59 if y else 44)),
         '(1 if x == 44 else 0) if y == 0 else (1 if x == 59 else 0)', ('== 59','== 58')),
]
STATES = [
    Case('queue_admit', (4, 5, 0, 1), lambda x,y: x + int(x < 5 and y == 1),
         '(x + 1 if x < 5 else x) if y == 1 else x', ('x < 5','x <= 5')),
    Case('queue_take', (0, 3, 0, 1), lambda x,y: max(0,x-int(y==1)),
         '(x - 1 if x > 0 else 0) if y == 1 else x', ('y == 1','y == 0')),
    Case('traffic_signal', (1, 2, 0, 1), lambda x,y: (x+int(y==1))%3,
         '(x + 1) % 3 if y == 1 else x % 3', ('% 3','% 4')),
    Case('retry_backoff', (8, 16, 0, 1), lambda x,y: 1 if y else min(30,2*x),
         '1 if y != 0 else (30 if x >= 15 else x * 2)', ('30','32')),
    Case('debounce', (1, 2, 0, 1), lambda x,y: min(x+1,3) if y else 0,
         '0 if y == 0 else (3 if x >= 2 else x + 1)', ('x >= 2','x >= 1')),
    Case('session_state', (1, 2, 1, 2), lambda x,y: {(1,1):2,(2,2):0}.get((x,y),x),
         '(2 if y == 1 else x) if x == 1 else ((0 if y == 2 else x) if x == 2 else x)', ('y == 2','y == 1')),
    Case('battery_charge', (98, 99, 0, 1), lambda x,y: min(x+2,100) if y else max(0,x-1),
         '(0 if x == 0 else x - 1) if y == 0 else (100 if x >= 98 else x + 2)', ('100','99')),
    Case('rotor_step', (0, 7, 0, 1), lambda x,y: (x+(1 if y else -1))&7,
         '(x + 7) % 8 if y == 0 else (x + 1) % 8', ('+ 7','+ 6')),
    Case('window_counter', (59, 60, 10, 255), lambda x,y: y+1 if x in range(60) else 1,
         '1 if x >= 60 else y + 1', ('>= 60','> 60')),
    Case('thermostat', (18, 23, 0, 1), lambda x,y: int(x<=18 or (x<23 and y==1)),
         '1 if x <= 18 else (0 if x >= 23 else (1 if y == 1 else 0))', ('x <= 18','x < 18')),
]

POLICY = [
    Case('role_threshold', (2, 3, 2, 4), lambda x,y: int(y in range(x+1)),
         '1 if x >= y else 0', ('>=','>')),
    Case('locked_login', (2, 3, 0, 1), lambda x,y: int(x<3 and y==1),
         '0 if x >= 3 else (1 if y == 1 else 0)', ('>= 3','> 3')),
    Case('idle_expiry', (30, 31, 0, 1), lambda x,y: int(y==1 or x>30),
         '1 if y == 1 else (1 if x >= 31 else 0)', ('31','30')),
    Case('pin_attempts', (0, 2, 0, 1), lambda x,y: 3 if y==1 else max(0,x-1),
         '3 if y == 1 else (0 if x == 0 else x - 1)', ('3 if','2 if')),
    Case('second_factor', (0, 1, 0, 1), lambda x,y: int((x,y)==(1,1)),
         '(1 if x == 1 else 0) if y == 1 else 0', ('x == 1','x == 0')),
    Case('audit_level', (1, 3, 2, 3), lambda x,y: max(x,y),
         'x if x > y else y', ('x > y','x < y')),
    Case('spend_limit', (49, 50, 50, 51), lambda x,y: max(0,100-x-y),
         '0 if x + y >= 100 else 100 - (x + y)', ('else 100','else 101')),
    Case('quota_cost', (0, 9, 0, 10), lambda x,y: (x+y)*2+5 if x or y else 0,
         '0 if x + y == 0 else 5 + 2 * (x + y)', ('5 +','4 +')),
    Case('privilege_drop', (1, 3, 1, 2), lambda x,y: min(x,y),
         'x if x < y else y', ('x < y','x > y')),
    Case('maintenance_window', (5, 6, 0, 1), lambda x,y: int(x in range(6) and y==0),
         '0 if y != 0 else (1 if x < 6 else 0)', ('x < 6','x <= 6')),
]

GROUPS = dict(arithmetic=ARITHMETIC, bounds=BOUNDS, parsing=PARSERS, state=STATES, policy=POLICY)
