// Timed lines of text for writing lyrics, on a strip under the waveform and in a list: drag on empty strip space to add
// a line, drag a line to move it, drag its ends to change its start or end, type its text in the list (double-click it on
// the strip, or press Enter, to go there), Delete to remove it, Ctrl+Z / Ctrl+Shift+Z to undo / redo.
// Lines never overlap.

import { scrollSmoothly } from "../src/scroll.js";

/** Shortest line, in seconds. */
const MIN_LENGTH = 0.1;
/** Length of a line added by double-clicking empty space, in seconds (less when the next line is closer). */
const DEFAULT_LENGTH = 3;
/** Grab area at each end of a line, in pixels. */
const EDGE = 8;
/** Movement before a press counts as a drag, in pixels. */
const DRAG_THRESHOLD = 3;

/**
 * Groups (headed sections, like "Verse 1") and empty lines are only for showing the lyrics. They have no time: each
 * sits just above a line, in that line's `before`, and a group takes in everything below it up to the next group.
 * @typedef {{ group: string } | { blank: true }} Item
 * @typedef {{ start: number, end: number, text: string, before?: Item[] }} Line
 */

/**
 * @param {{
 *     element: HTMLElement,
 *     list: HTMLElement,
 *     formatTime: (time: number) => string,
 *     timeToX: (time: number) => number,
 *     xToTime: (x: number) => number,
 *     duration: () => number,
 *     onSeek: (time: number) => void,
 *     onChange: (lines: Line[]) => void,
 *     onEdge: (time: number | null) => void,
 *     fit: (line: Line, room: { from: number, to: number }) => { start: number, end: number } | null,
 *     canFit: () => boolean
 * }} options `fit` gives a line's start and end fitted to something (the vocals), within the free time around it. Positions are in pixels from the strip's inner left edge.
 */
export function createTrack({ element, list, formatTime, timeToX, xToTime, duration, onSeek, onChange, onEdge, fit, canFit }) {
    /** @type {Line[]} sorted by start */
    let lines = [];
    /** @type {Line | null} */
    let selected = null;
    /** @type {Line | null} */
    let editing = null;
    /** @type {Line | null} */
    let active = null;
    /** @type {string[]} */
    let undoStack = [];
    /** @type {string[]} */
    let redoStack = [];
    /** @type {Map<Line, HTMLElement>} on the strip */
    const views = new Map();
    /** @type {Map<Line, { element: HTMLElement, start: HTMLInputElement, end: HTMLInputElement, length: HTMLInputElement, text: HTMLInputElement, fit: HTMLButtonElement }>} in the list */
    const rows = new Map();
    /** @type {Map<Item, { element: HTMLElement, label: HTMLInputElement | null }>} group and empty-line rows in the list */
    const itemRows = new Map();
    /** @type {Line | null} the selected line last scrolled into view in the list */
    let shownSelected = null;
    /** @type {Line | null} the playing line last scrolled to in the list */
    let shownActive = null;
    const hint = document.createElement("span");
    hint.className = "track-hint";
    hint.textContent = "Drag here to add a line of text";

    /** Call before a change, so it can be undone. */
    function remember() {
        undoStack.push(JSON.stringify(lines));
        redoStack = [];
    }

    /** @param {Line} line */
    function remove(line) {
        remember();
        // Groups and empty lines above it stay, above the next line.
        const next = lines[lines.indexOf(line) + 1];
        if (line.before?.length && next) {
            next.before = [...line.before, ...(next.before ?? [])];
        }
        lines = lines.filter(other => other !== line);
        if (selected === line) {
            selected = null;
        }
        changed();
    }

    function changed() {
        lines.sort((a, b) => a.start - b.start);
        render();
    }

    /**
     * The free time around a line, from the end of the line before it to the start of the line after it.
     * For a line being drawn, `at` is where the drag began.
     * @param {Line} line
     */
    function room(line, at = line.start, until = line.end) {
        let from = 0;
        let to = duration();
        for (const other of lines) {
            if (other === line) {
                continue;
            }
            if (other.end <= at) {
                from = Math.max(from, other.end);
            } else if (other.start >= until) {
                to = Math.min(to, other.start);
            }
        }
        return { from, to };
    }

    function render() {
        for (const [line, view] of views) {
            if (!lines.includes(line)) {
                view.remove();
                views.delete(line);
            }
        }
        for (const line of lines) {
            let view = views.get(line);
            if (!view) {
                view = document.createElement("div");
                view.className = "line";
                views.set(line, view);
                element.append(view);
            }
            const left = timeToX(line.start);
            view.style.left = `${left}px`;
            view.style.width = `${Math.max(2, timeToX(line.end) - left)}px`;
            view.classList.toggle("selected", line === selected);
            view.classList.toggle("active", line === active);
            if (line !== editing) {
                view.textContent = line.text;
                view.title = line.text;
            }
        }
        hint.hidden = lines.length > 0;
        if (!hint.isConnected) {
            element.append(hint);
        }
        renderList();
        onChange(lines);
    }

    function renderList() {
        for (const [line, row] of rows) {
            if (!lines.includes(line)) {
                row.element.remove();
                rows.delete(line);
            }
        }
        const items = new Set(lines.flatMap(line => line.before ?? []));
        for (const [item, row] of itemRows) {
            if (!items.has(item)) {
                row.element.remove();
                itemRows.delete(item);
            }
        }
        /** @type {HTMLElement[]} the rows in order */
        const order = [];
        lines.forEach(line => {
            for (const item of line.before ?? []) {
                let itemRow = itemRows.get(item);
                if (!itemRow) {
                    itemRow = makeItemRow(item);
                    itemRows.set(item, itemRow);
                }
                if (itemRow.label && "group" in item && itemRow.label !== document.activeElement) {
                    itemRow.label.value = item.group;
                }
                order.push(itemRow.element);
            }
            let row = rows.get(line);
            if (!row) {
                row = makeRow(line);
                rows.set(line, row);
            }
            order.push(row.element);
        });
        // Only rows out of order move: moving the row being typed in would take the focus away.
        order.forEach((element, i) => {
            if (list.children[i] !== element) {
                list.insertBefore(element, list.children[i] ?? null);
            }
        });
        lines.forEach(line => {
            const row = /** @type {NonNullable<ReturnType<typeof rows.get>>} */ (rows.get(line));
            row.element.classList.toggle("selected", line === selected);
            row.element.classList.toggle("active", line === active);
            row.fit.disabled = !canFit();
            // A field being typed in keeps what's typed.
            for (const [input, value] of [[row.start, formatTime(line.start)], [row.end, formatTime(line.end)], [row.length, formatLength(line)], [row.text, line.text]]) {
                if (input !== document.activeElement && input.value !== value) {
                    input.value = value;
                }
            }
        });
        // A newly selected line is brought into sight. The playing line is kept a third of the way down, so the lines
        // coming up show, unless a field in the list is being typed in.
        if (selected && selected !== shownSelected) {
            rows.get(selected)?.element.scrollIntoView({ block: "nearest" });
        }
        shownSelected = selected;
        if (active && active !== shownActive && !list.contains(document.activeElement)) {
            const row = rows.get(active)?.element;
            if (row) {
                const top = list.scrollTop + row.getBoundingClientRect().top - list.getBoundingClientRect().top;
                scrollSmoothly(list, top - list.clientHeight / 3);
            }
        }
        shownActive = active;
    }

    /** "1:05.25", "65.25", "1:05" or "3.5 s" in seconds, or NaN. @param {string} value */
    function parseTime(value) {
        const match = value.trim().match(/^(?:(\d+):)?(\d+(?:[.,]\d*)?)\s*s?$/);
        return match ? Number(match[1] ?? 0) * 60 + Number(match[2].replace(",", ".")) : NaN;
    }

    /**
     * Sets a line's start or end, kept clear of its neighbours and at least the shortest length.
     * @param {Line} line @param {"start" | "end"} edge
     */
    function setEdge(line, edge, time) {
        const { from, to } = room(line);
        const value = edge === "start"
            ? Math.min(line.end - MIN_LENGTH, Math.max(from, time))
            : Math.max(line.start + MIN_LENGTH, Math.min(to, time));
        if (Math.abs(value - line[edge]) < 1e-6) {
            return false;
        }
        remember();
        line[edge] = value;
        changed();
        return true;
    }

    /** A line's length: "3.25 s". @param {Line} line */
    function formatLength(line) {
        return `${(line.end - line.start).toFixed(2)} s`;
    }

    /**
     * A list row: the line's start, end and length, and its text, all editable. Clicking the row elsewhere selects the
     * line and plays from its start.
     * @param {Line} line
     */
    function makeRow(line) {
        const element = document.createElement("li");
        element.className = "row";
        const field = (className, placeholder) => {
            const input = document.createElement("input");
            input.type = "text";
            input.className = className;
            input.spellcheck = false;
            input.placeholder = placeholder;
            return input;
        };
        const startInput = field("row-time", "Start");
        const endInput = field("row-time", "End");
        const lengthInput = field("row-time row-length", "Length");
        const textInput = field("row-text", "Text");
        const dash = document.createElement("span");
        dash.className = "row-dash";
        dash.textContent = "–";
        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "small icon row-delete";
        deleteButton.title = "Delete";
        deleteButton.setAttribute("aria-label", "Delete");
        deleteButton.innerHTML = `<svg><use href="#icon-trash"/></svg>`;
        deleteButton.addEventListener("click", event => {
            event.stopPropagation();
            remove(line);
        });
        const groupButton = iconButton("icon-heading", "Group above", () => {
            const item = { group: "" };
            addAbove(line, item);
            itemRows.get(item)?.label?.focus();
        });
        const blankButton = iconButton("icon-blank", "Empty line above", () => addAbove(line, { blank: true }));
        const fitButton = iconButton("icon-fit", "Fit to the vocals (A)", () => fitLine(line));
        element.append(startInput, dash, endInput, lengthInput, fitButton, textInput, groupButton, blankButton, deleteButton);

        element.addEventListener("click", event => {
            if (!(event.target instanceof HTMLInputElement)) {
                selected = line;
                onSeek(line.start);
                render();
            }
        });
        for (const input of [startInput, endInput, lengthInput, textInput]) {
            input.addEventListener("focus", () => {
                if (selected !== line) {
                    selected = line;
                    render();
                }
            });
            // Typing stays in the field: Space, Delete and Esc mustn't reach the page's shortcuts.
            input.addEventListener("keydown", event => event.stopPropagation());
        }

        // Times: typed and confirmed with Enter or by leaving the field; Esc or something that isn't a time puts the
        // old value back. Up/Down and the wheel nudge by 0.1 s (with Shift: 1 s). The length moves the end.
        /** @typedef {"start" | "end" | "length"} Field */
        /** @param {Field} kind */
        const shown = kind => kind === "length" ? formatLength(line) : formatTime(line[kind]);
        /** @param {Field} kind */
        const current = kind => kind === "length" ? line.end - line.start : line[kind];
        /** @param {Field} kind @param {number} value */
        const apply = (kind, value) => kind === "length" ? setEdge(line, "end", line.start + value) : setEdge(line, kind, value);
        for (const [input, kind] of /** @type {[HTMLInputElement, Field][]} */ ([[startInput, "start"], [endInput, "end"], [lengthInput, "length"]])) {
            const commit = () => {
                // Untouched, the shown value is rounded: applying it would move the line by a few milliseconds.
                if (input.value === shown(kind)) {
                    return;
                }
                const time = parseTime(input.value);
                if (Number.isFinite(time)) {
                    apply(kind, time);
                }
                input.value = shown(kind);
            };
            const nudge = (event, direction) => {
                event.preventDefault();
                const time = parseTime(input.value);
                apply(kind, (Number.isFinite(time) ? time : current(kind)) + direction * (event.shiftKey ? 1 : 0.1));
                input.value = shown(kind);
            };
            input.addEventListener("keydown", event => {
                if (event.key === "Enter") {
                    commit();
                    input.select();
                } else if (event.key === "Escape") {
                    input.value = shown(kind);
                    input.blur();
                } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    nudge(event, event.key === "ArrowUp" ? 1 : -1);
                }
            });
            input.addEventListener("blur", commit);
            input.addEventListener("wheel", event => {
                if (input === document.activeElement) {
                    nudge(event, event.deltaY < 0 ? 1 : -1);
                }
            }, { passive: false });
        }

        // Text: applied as it's typed, undone in one step. Enter or Down goes to the next line's text, Up to the one
        // before; Esc puts back what it was.
        let before = "";
        let typedFrom = "";
        textInput.addEventListener("focus", () => {
            editing = line;
            before = JSON.stringify(lines);
            typedFrom = line.text;
        });
        textInput.addEventListener("input", () => {
            line.text = textInput.value;
            render();
        });
        textInput.addEventListener("blur", () => {
            editing = null;
            line.text = textInput.value.trim();
            if (line.text !== typedFrom) {
                undoStack.push(before);
                redoStack = [];
            }
            render();
        });
        textInput.addEventListener("keydown", event => {
            const index = lines.indexOf(line);
            if (event.key === "Enter" || event.key === "ArrowDown") {
                event.preventDefault();
                focusRow(lines[index + 1]) || (event.key === "Enter" && textInput.blur());
            } else if (event.key === "ArrowUp") {
                event.preventDefault();
                focusRow(lines[index - 1]);
            } else if (event.key === "Escape") {
                textInput.value = typedFrom;
                line.text = typedFrom;
                textInput.blur();
            }
        });
        return { element, start: startInput, end: endInput, length: lengthInput, text: textInput, fit: fitButton };
    }

    /**
     * Moves a line's start and end to where `fit` puts them, within the free time around it (undoable).
     * @param {Line} line
     */
    function fitLine(line) {
        const span = canFit() ? fit(line, room(line)) : null;
        if (span && (span.start !== line.start || span.end !== line.end)) {
            remember();
            line.start = span.start;
            line.end = span.end;
            changed();
        }
    }

    /**
     * A small button with an icon, in a row; a click on it doesn't select the row.
     * @param {string} icon @param {string} label @param {() => void} action
     */
    function iconButton(icon, label, action) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "small icon row-add";
        button.title = label;
        button.setAttribute("aria-label", label);
        button.innerHTML = `<svg><use href="#${icon}"/></svg>`;
        button.addEventListener("click", event => {
            event.stopPropagation();
            action();
        });
        return button;
    }

    /** @param {Line} line @param {Item} item */
    function addAbove(line, item) {
        remember();
        line.before = [...(line.before ?? []), item];
        changed();
    }

    /**
     * A row for a group (its name, editable) or an empty line, with a button to remove it.
     * @param {Item} item
     */
    function makeItemRow(item) {
        const element = document.createElement("li");
        element.className = "row row-item";
        /** @type {HTMLInputElement | null} */
        let label = null;
        if ("group" in item) {
            element.classList.add("row-heading");
            const input = document.createElement("input");
            label = input;
            input.type = "text";
            input.className = "row-text row-group";
            input.spellcheck = false;
            input.placeholder = "Group name";
            input.value = item.group;
            // Like a line's text: applied as it's typed, undone in one step, Esc puts back what it was.
            let before = "";
            let typedFrom = "";
            input.addEventListener("focus", () => {
                before = JSON.stringify(lines);
                typedFrom = item.group;
            });
            input.addEventListener("input", () => {
                item.group = input.value;
                render();
            });
            input.addEventListener("blur", () => {
                item.group = input.value.trim();
                if (item.group !== typedFrom) {
                    undoStack.push(before);
                    redoStack = [];
                }
                render();
            });
            input.addEventListener("keydown", event => {
                event.stopPropagation();
                if (event.key === "Enter") {
                    input.blur();
                } else if (event.key === "Escape") {
                    input.value = typedFrom;
                    item.group = typedFrom;
                    input.blur();
                }
            });
            element.append(input);
        } else {
            const text = document.createElement("span");
            text.className = "row-blank";
            text.textContent = "Empty line";
            element.append(text);
        }
        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "small icon row-delete";
        deleteButton.title = "Delete";
        deleteButton.setAttribute("aria-label", "Delete");
        deleteButton.innerHTML = `<svg><use href="#icon-trash"/></svg>`;
        deleteButton.addEventListener("click", () => {
            const owner = lines.find(line => line.before?.includes(item));
            if (!owner) {
                return;
            }
            remember();
            owner.before = owner.before?.filter(other => other !== item);
            if (!owner.before?.length) {
                delete owner.before;
            }
            changed();
        });
        element.append(deleteButton);
        return { element, label };
    }

    /** Puts the cursor at the end of a line's text in the list. @param {Line | undefined} line */
    function focusRow(line) {
        const input = line ? rows.get(line)?.text : undefined;
        if (!input) {
            return false;
        }
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
        return true;
    }

    /** Types into a line's text in the list (on the strip a line can be a few pixels wide). @param {Line} line */
    function edit(line) {
        selected = line;
        render();
        focusRow(line);
    }

    /** Pixels from the strip's inner left edge. */
    function localX(event) {
        return event.clientX - element.getBoundingClientRect().left - element.clientLeft;
    }

    /** What a press at `x` grabs: a line's start or end, the whole line, or empty space. */
    function hitAt(target, x) {
        const view = target instanceof Element ? target.closest(".line") : null;
        const line = view ? [...views].find(([, v]) => v === view)?.[0] ?? null : null;
        if (!line) {
            return { mode: "create", line: null };
        }
        const left = timeToX(line.start);
        const right = timeToX(line.end);
        // On a narrow line the ends share the middle, so moving it stays possible.
        const edge = Math.min(EDGE, (right - left) / 3);
        if (x - left < edge) {
            return { mode: "start", line };
        }
        if (right - x < edge) {
            return { mode: "end", line };
        }
        return { mode: "move", line };
    }

    /**
     * @type {{ mode: string, line: Line | null, x: number, start: number, end: number, before: string,
     *     moved: boolean } | null}
     */
    let drag = null;

    /** @type {HTMLElement | null} the line whose end is highlighted */
    let edgeView = null;
    /**
     * Highlights a line's start or end, the one a press would grab; any other mode clears it.
     * @param {Line | null} line @param {string} mode
     */
    function highlightEdge(line, mode) {
        edgeView?.classList.remove("edge-start", "edge-end");
        edgeView = line && (mode === "start" || mode === "end") ? views.get(line) ?? null : null;
        edgeView?.classList.add(`edge-${mode}`);
    }

    element.addEventListener("pointerdown", event => {
        if (event.button !== 0 || duration() <= 0) {
            return;
        }
        const x = localX(event);
        const { mode, line } = hitAt(event.target, x);
        const at = Math.min(duration(), Math.max(0, xToTime(x)));
        drag = {
            mode,
            line,
            x,
            start: line ? line.start : at,
            end: line ? line.end : at,
            before: JSON.stringify(lines),
            moved: false
        };
        element.setPointerCapture(event.pointerId);
    });

    element.addEventListener("pointermove", event => {
        const x = localX(event);
        if (!drag) {
            const { mode, line } = hitAt(event.target, x);
            element.style.cursor = mode === "start" || mode === "end" ? "ew-resize" : "";
            highlightEdge(line, mode);
            return;
        }
        if (!drag.moved && Math.abs(x - drag.x) < DRAG_THRESHOLD) {
            return;
        }
        if (!drag.moved && drag.mode === "create") {
            drag.line = { start: drag.start, end: drag.start, text: "" };
            lines.push(drag.line);
        }
        drag.moved = true;
        const line = /** @type {Line} */ (drag.line);
        const at = Math.min(duration(), Math.max(0, xToTime(x)));
        if (drag.mode === "move") {
            const { from, to } = room(line);
            const length = drag.end - drag.start;
            const start = Math.min(to - length, Math.max(from, drag.start + at - xToTime(drag.x)));
            line.start = start;
            line.end = start + length;
        } else if (drag.mode === "start") {
            line.start = Math.min(line.end - MIN_LENGTH, Math.max(room(line).from, at));
        } else if (drag.mode === "end") {
            line.end = Math.max(line.start + MIN_LENGTH, Math.min(room(line).to, at));
        } else {
            // New line: from where the drag began to the pointer, either way, up to its neighbours.
            const { from, to } = room(line, drag.start, drag.start);
            line.start = Math.max(from, Math.min(drag.start, at));
            line.end = Math.min(to, Math.max(drag.start, at));
        }
        selected = line;
        render();
        if (drag.mode === "start" || drag.mode === "end") {
            onEdge(line[drag.mode]);
        }
    });

    element.addEventListener("pointerup", () => {
        if (!drag) {
            return;
        }
        const { moved, mode, line, before } = drag;
        drag = null;
        onEdge(null);
        if (!moved) {
            // A click: on a line, select it and play from its start; on empty space, drop the selection.
            selected = line;
            if (line) {
                onSeek(line.start);
            }
            render();
            return;
        }
        const created = /** @type {Line} */ (line);
        if (mode === "create" && created.end - created.start < MIN_LENGTH) {
            lines = lines.filter(other => other !== created);
            selected = null;
            render();
            return;
        }
        undoStack.push(before);
        redoStack = [];
        changed();
        if (mode === "create") {
            edit(created);
        }
    });

    element.addEventListener("pointerleave", () => {
        if (!drag) {
            highlightEdge(null, "");
        }
    });

    element.addEventListener("dblclick", event => {
        const x = localX(event);
        const { line } = hitAt(event.target, x);
        if (line) {
            edit(line);
            return;
        }
        // Empty space: a new line of a few seconds there, if it fits.
        const at = Math.min(duration(), Math.max(0, xToTime(x)));
        const { to } = room({ start: at, end: at, text: "" });
        if (to - at < MIN_LENGTH) {
            return;
        }
        remember();
        const added = { start: at, end: Math.min(to, at + DEFAULT_LENGTH), text: "" };
        lines.push(added);
        changed();
        edit(added);
    });

    /** @param {string[]} from @param {string[]} to */
    function step(from, to) {
        const state = from.pop();
        if (state === undefined) {
            return;
        }
        to.push(JSON.stringify(lines));
        lines = JSON.parse(state);
        selected = null;
        changed();
    }

    return {
        /** Starts over with no lines, for a newly opened song. */
        clear() {
            lines = [];
            selected = null;
            editing = null;
            undoStack = [];
            redoStack = [];
            render();
        },
        /** The lines, sorted by start. */
        get lines() {
            return lines;
        },
        /** The line playing, if any. */
        get active() {
            return active;
        },
        /** Selects a line by its place in the list and plays from its start. @param {number} index */
        seekTo(index) {
            const line = lines[index];
            if (line) {
                selected = line;
                onSeek(line.start);
                render();
            }
        },
        /** Puts other lines in place of all of them (undoable). @param {Line[]} replacement */
        replace(replacement) {
            remember();
            lines = replacement;
            selected = null;
            changed();
        },
        /** Re-positions the lines, after the view moved or zoomed. */
        layout: render,
        /** Marks the line playing at `time`. */
        setTime(time) {
            // The audio element lands a hair before a time it's sent to, so a line counts from just before its start.
            const playing = lines.find(line => time >= line.start - 0.01 && time < line.end) ?? null;
            if (playing !== active) {
                active = playing;
                render();
            }
        },
        /** Fits the selected line (see `fit`). @returns {boolean} whether there was a line to fit */
        fitSelected() {
            if (!selected) {
                return false;
            }
            fitLine(selected);
            return true;
        },
        /**
         * Shortcuts for the selected line, and undo / redo.
         * @param {KeyboardEvent} event
         * @returns {boolean} whether the key was used
         */
        handleKey(event) {
            const ctrl = event.ctrlKey || event.metaKey;
            if (ctrl && event.key.toLowerCase() === "z") {
                if (event.shiftKey) {
                    step(redoStack, undoStack);
                } else {
                    step(undoStack, redoStack);
                }
                return true;
            }
            if (ctrl && event.key.toLowerCase() === "y") {
                step(redoStack, undoStack);
                return true;
            }
            if (!selected) {
                return false;
            }
            if (event.key === "Delete" || event.key === "Backspace") {
                remove(selected);
                return true;
            }
            if (event.key === "Enter") {
                edit(selected);
                return true;
            }
            if (event.key === "Escape") {
                selected = null;
                render();
                return true;
            }
            return false;
        }
    };
}
