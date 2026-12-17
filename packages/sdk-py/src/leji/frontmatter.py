"""YAML frontmatter extraction with YAML 1.2 core scalar semantics.

PyYAML implements YAML 1.1, whose plain scalars include forms YAML 1.2 dropped
(``yes``/``no`` booleans, dates, ``0b`` and underscore numbers, base 60, the ``<<``
and ``=`` keys) and lack forms it added (``0o17``, ``1e3``). The Node SDK's ``yaml``
package and the Go SDK's reader follow the YAML 1.2 core schema. The loader below
carries no PyYAML resolver: it resolves a plain scalar by the core schema's own
patterns, spells every mapping key as a string the way the other two readers do, and
walks the composed document before building it, so the three SDKs read one
frontmatter block as one set of values or refuse it in the same words.
"""

from __future__ import annotations

import decimal
import math
import re
from dataclasses import dataclass
from typing import Any

import yaml


class _Refused(yaml.YAMLError):
    """A block the walk in ``_structure_problem`` refuses; its text is the reason."""


# The most values the aliases of one block may bring in, each alias counted as every
# value of the node it names. Far above any hand-written block, and far below what
# would exhaust a reader that copies what an alias names, as the Go reader does.
_MAX_ALIASED_VALUES = 1_000_000

# The most levels a block may nest: the sequences and mappings on one path down from
# the block's own mapping, which is the first, each alias counted as the levels of the
# node it names. Far above any hand-written block, and far below the depth at which a
# reader or a command that walks the value recursively runs out of stack.
_MAX_DEPTH = 100

# The depth refusal, in the same words wherever the depth is met.
_TOO_DEEP = f"the frontmatter nests more than {_MAX_DEPTH} levels"


def _js_number(number: float) -> str:
    """A finite number spelled as JavaScript's ``String`` spells it, which is how the
    Node reader spells a numeric mapping key: ``1000``, ``0.5``, ``1e+21``, ``1e-7``."""
    if number == 0:
        return "0"
    _sign, digit_tuple, exponent = decimal.Decimal(repr(abs(number))).normalize().as_tuple()
    digits = "".join(map(str, digit_tuple))
    point = len(digits) + int(exponent)
    if len(digits) <= point <= 21:
        spelled = digits + "0" * (point - len(digits))
    elif 0 < point <= 21:
        spelled = f"{digits[:point]}.{digits[point:]}"
    elif -6 < point <= 0:
        spelled = "0." + "0" * -point + digits
    else:
        mantissa = digits[0] + (f".{digits[1:]}" if len(digits) > 1 else "")
        spelled = f"{mantissa}e{'+' if point > 0 else '-'}{abs(point - 1)}"
    return ("-" if number < 0 else "") + spelled


def _key_string(key: Any) -> str:
    """A scalar key as the result holds it: null is the empty string, a boolean or a
    number is its JavaScript spelling, a string is itself. Two keys of one mapping
    with the same string are one key twice, in the three readers."""
    if key is None:
        return ""
    if isinstance(key, bool):
        return "true" if key else "false"
    if isinstance(key, (int, float)):
        return _js_number(float(key))
    return str(key)


def _structure_problem(loader: yaml.SafeLoader, root: yaml.Node) -> str | None:
    """The first reason the composed block cannot be read as a value, or None.

    The walk is in document order, each mapping's pairs in turn, key then value, as
    the Node and Go readers walk theirs, so the three refuse one block in the same
    words. It refuses a sequence or a mapping used as a key, a key its mapping already
    holds, an alias to a node that contains it (the value would contain itself), a
    block that nests more than _MAX_DEPTH levels, and aliases that bring in more than
    _MAX_ALIASED_VALUES values. PyYAML hands an alias back as the node its anchor
    names, so a node met a second time is an alias, and one met while it is still open
    contains it. A ``!!pairs`` or ``!!omap`` entry is composed as a one-pair mapping,
    so it is walked as one. The walk keeps its own stack: a deep block costs no
    recursion here.
    """
    sizes: dict[int, int] = {}
    depths: dict[int, int] = {}
    open_nodes: set[int] = set()
    # Each frame: the node, its children, the next child, its count, its keys, and the
    # most levels below it so far.
    stack: list[list[Any]] = []
    aliased = 0
    node: yaml.Node = root
    pending = True
    while True:
        if pending:
            pending = False
            ident = id(node)
            size = 1
            if ident in open_nodes:
                return "an alias refers to a node that contains it"
            if ident in sizes:
                levels = depths.get(ident, 0)
                if len(stack) + levels > _MAX_DEPTH:
                    return _TOO_DEEP
                if stack:
                    stack[-1][5] = max(stack[-1][5], levels)
                size = sizes[ident]
                aliased += size
                if aliased > _MAX_ALIASED_VALUES:
                    return f"the aliases bring in more than {_MAX_ALIASED_VALUES} values"
            elif isinstance(node, (yaml.MappingNode, yaml.SequenceNode)):
                if isinstance(node, yaml.MappingNode):
                    children = [part for pair in node.value for part in pair]
                else:
                    children = list(node.value)
                if len(stack) + 1 > _MAX_DEPTH:
                    return _TOO_DEEP
                open_nodes.add(ident)
                stack.append([node, children, 0, 1, set(), 0])
                continue
            else:
                sizes[ident] = 1
            if not stack:
                return None
            stack[-1][3] += size
        frame = stack[-1]
        parent, children, at, total, keys, deepest = frame
        if at == len(children):
            stack.pop()
            open_nodes.discard(id(parent))
            sizes[id(parent)] = total
            depths[id(parent)] = 1 + deepest
            if not stack:
                return None
            stack[-1][3] += total
            stack[-1][5] = max(stack[-1][5], 1 + deepest)
            continue
        child = children[at]
        if isinstance(parent, yaml.MappingNode) and at % 2 == 0:
            if isinstance(child, (yaml.MappingNode, yaml.SequenceNode)):
                return "a sequence or a mapping is used as a mapping key"
            spelled = _key_string(loader.construct_object(child))
            if spelled in keys:
                return f"duplicate key: {spelled}"
            keys.add(spelled)
        frame[2] = at + 1
        node = child
        pending = True


class _LejiLoader(yaml.SafeLoader):
    def construct_document(self, node):
        problem = _structure_problem(self, node)
        if problem is not None:
            raise _Refused(problem)
        return super().construct_document(node)

    def construct_mapping(self, node, deep=False):
        # The walk has refused a sequence or a mapping as a key and a key given
        # twice, so every key here is a scalar with a string of its own.
        if not isinstance(node, yaml.MappingNode):
            raise yaml.constructor.ConstructorError(
                None, None, f"expected a mapping node, but found {node.id}", node.start_mark
            )
        return {
            _key_string(self.construct_object(key_node, deep=deep)): self.construct_object(
                value_node, deep=deep
            )
            for key_node, value_node in node.value
        }


# The YAML 1.2 core schema's plain scalars, the same patterns the Node and Go readers
# use. Each ends in ``\Z``: PyYAML tests a pattern with ``match``, and ``$`` would
# also match before a final line feed.
_NULL = re.compile(r"^(?:~|null|Null|NULL|)\Z")
_BOOL = re.compile(r"^(?:true|True|TRUE|false|False|FALSE)\Z")
_INT = re.compile(r"^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)\Z")
_FLOAT = re.compile(r"^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?\Z")

# A decimal integer of more than this many significant digits is at least 10**309,
# past the largest double. It stays below the smallest digit limit Python can be set
# to (640), so no conversion here depends on the interpreter's configuration.
_MAX_FINITE_DIGITS = 309


def _construct_int(loader: yaml.SafeLoader, node: yaml.ScalarNode) -> Any:
    """A core-schema integer. A number with no finite value stays its own text, as in
    the Node and Go readers: frontmatter is validated and printed as JSON, which has
    no such value. PyYAML's own constructor reads YAML 1.1 (``017`` as octal 15) and
    raises on a word it cannot convert, so it is not used."""
    text = loader.construct_scalar(node)
    if not _INT.match(text):
        return text
    if text.startswith(("0o", "0x")):
        # A power-of-two base, which Python's digit limit does not cover.
        number = int(text[2:], 8 if text[1] == "o" else 16)
    else:
        # Leading zeros carry no value: a long spelling of a small number is that
        # number, as the other two readers read it.
        significant = text.lstrip("+-").lstrip("0") or "0"
        if len(significant) > _MAX_FINITE_DIGITS:
            return text
        number = int(("-" if text.startswith("-") else "") + significant)
    try:
        float(number)
    except OverflowError:
        return text
    return number


def _construct_float(loader: yaml.SafeLoader, node: yaml.ScalarNode) -> Any:
    """A core-schema float, or its own text when the value is not finite."""
    text = loader.construct_scalar(node)
    if not _FLOAT.match(text):
        return text
    number = float(text)
    return number if math.isfinite(number) else text


def _construct_bool(loader: yaml.SafeLoader, node: yaml.ScalarNode) -> Any:
    """A word an explicit ``!!bool`` tag marks: a core-schema boolean, else its text,
    as the Node and Go readers read it. PyYAML's own constructor reads YAML 1.1
    (``yes`` as true) and raises a ``KeyError`` on any other word."""
    text = loader.construct_scalar(node)
    return text in ("true", "True", "TRUE") if _BOOL.match(text) else text


def _construct_text(loader: yaml.SafeLoader, node: yaml.ScalarNode) -> Any:
    """A scalar an explicit ``!!timestamp`` or ``!!binary`` tag marks, read as its text,
    as the Go reader reads it. PyYAML would build a date or bytes, which JSON cannot
    hold, so a finding that quotes the value or an index that writes it would stop
    the command; and its date constructor raises on a word that is not a date."""
    return loader.construct_scalar(node)


# Start from no resolver at all, so no YAML 1.1 form survives a PyYAML upgrade either.
_LejiLoader.yaml_implicit_resolvers = {}
_LejiLoader.add_implicit_resolver("tag:yaml.org,2002:null", _NULL, ["~", "n", "N", ""])
_LejiLoader.add_implicit_resolver("tag:yaml.org,2002:bool", _BOOL, list("tTfF"))
# Integers before floats: both lists hold the digits, and the first match wins.
_LejiLoader.add_implicit_resolver("tag:yaml.org,2002:int", _INT, list("-+0123456789"))
_LejiLoader.add_implicit_resolver("tag:yaml.org,2002:float", _FLOAT, list("-+0123456789."))
_LejiLoader.add_constructor("tag:yaml.org,2002:int", _construct_int)
_LejiLoader.add_constructor("tag:yaml.org,2002:float", _construct_float)
_LejiLoader.add_constructor("tag:yaml.org,2002:bool", _construct_bool)
_LejiLoader.add_constructor("tag:yaml.org,2002:timestamp", _construct_text)
_LejiLoader.add_constructor("tag:yaml.org,2002:binary", _construct_text)
# A set is a mapping whose values are null; read as that mapping, as the Go reader
# reads it, since a Python set is another value JSON cannot hold.
_LejiLoader.add_constructor("tag:yaml.org,2002:set", yaml.SafeLoader.construct_yaml_map)


@dataclass
class Frontmatter:
    data: dict[str, Any] | None
    body: str
    error: str | None = None


# Group 1 is the line terminator ending the block's last line; parse_frontmatter
# slices by its end so a CRLF file's terminator is kept whole.
_FENCE = re.compile(r"(\r?\n)---[ \t]*\r?\n")

# The characters YAML allows nowhere in a document: the C0 controls other than tab,
# line feed and carriage return, DEL, the C1 controls other than U+0085, and the two
# noncharacters. PyYAML refuses them itself; the check is made here so that the three
# SDKs refuse the same set in the same words, whatever each library says.
_NOT_YAML = re.compile(
    r"[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u0084\u0086-\u009F\ufffe\uffff]"
)


def parse_frontmatter(text: str) -> Frontmatter:
    if not (text.startswith(("---\n", "---\r\n"))):
        return Frontmatter(data=None, body=text)
    fence = _FENCE.search(text[3:])
    if not fence:
        return Frontmatter(data=None, body=text, error="unterminated frontmatter block")
    # ``end(1)`` closes the terminator group, which opens at the match start:
    # slicing to it keeps the whole terminator. Taking a fixed single character
    # leaves a CRLF file's bare ``\r`` in the raw YAML, which PyYAML tolerates but
    # the Node SDK's parser folds into the last scalar's value. All three SDKs hand
    # their YAML library the same bytes rather than relying on a library's leniency.
    raw = text[3 : 3 + fence.end(1)]
    body = text[3 + fence.end() :]
    disallowed = _NOT_YAML.search(raw)
    if disallowed:
        return Frontmatter(
            data=None,
            body=body,
            error=(
                f"invalid YAML: the frontmatter holds U+{ord(disallowed.group()):04X}, "
                "a character YAML does not allow"
            ),
        )
    try:
        data = yaml.load(raw, Loader=_LejiLoader)
    except RecursionError:
        # PyYAML composes a nested node by recursion, and nothing else in the load
        # recurses with the block's depth. How deep that goes moves with the caller,
        # and the interpreter words the error more than one way, so a block nested
        # past it is refused in the words of the depth bound it passed long before.
        # That holds where the caller leaves the composer room past the bound, as
        # every leji command does; a caller that enters this reader with almost no
        # recursion room left would get the same words for a shallow block.
        return Frontmatter(data=None, body=body, error=f"invalid YAML: {_TOO_DEEP}")
    except yaml.YAMLError as e:
        # What else the block's content can make go wrong: every PyYAML error and the
        # walk's refusals. Anything else is the command's own failure and is not
        # reported as this document's.
        first_line = str(e).split("\n")[0] or type(e).__name__
        return Frontmatter(data=None, body=body, error=f"invalid YAML: {first_line}")
    if data is None or not isinstance(data, dict):
        return Frontmatter(data=None, body=body, error="frontmatter is not a YAML mapping")
    return Frontmatter(data=data, body=body)
