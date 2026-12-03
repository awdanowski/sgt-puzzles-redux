/*
 * emccpre.js: one of the Javascript components of an Emscripten-based
 * web/Javascript front end for Puzzles.
 *
 * The other parts of this system live in emcc.c and emcclib.js. It
 * also depends on being run in the context of a web page containing
 * an appropriate collection of bits and pieces (a canvas, some
 * buttons and links etc), which is generated for each puzzle by the
 * script html/jspage.pl.
 *
 * This file contains the Javascript code which is prefixed unmodified
 * to Emscripten's output via the --pre-js option. It declares all our
 * global variables, and provides the puzzle init function and a
 * couple of other helper functions.
 */

// Because this script is run using <script defer>, we can guarantee
// that the DOM is complete, so it's OK to look up elements
// immediately.  On the other hand, the Emscripten runtime hasn't
// started yet, so Module.cwrap isn't safe.

// Error handler to make any failures from here on visible to the
// user, maybe.
window.addEventListener("error", function (e) {
    alert(e.message);
});

// To avoid flicker while doing complicated drawing, we use two
// canvases, the same size. One is actually on the web page, and the
// other is off-screen. We do all our drawing on the off-screen one
// first, and then copy rectangles of it to the on-screen canvas in
// response to draw_update() calls by the game backend.
var onscreen_canvas, offscreen_canvas;

// A persistent drawing context for the offscreen canvas, to save
// requesting it for each individual graphics operation.
var ctx;

// Bounding rectangle for the copy to the onscreen canvas that will be
// done at drawing end time. Updated by js_canvas_draw_update and used
// by js_canvas_end_draw.
var update_xmin, update_xmax, update_ymin, update_ymax;

// Colour strings to use when drawing, to save converting them from C
// every time.
var colours = [];

// Module object for Emscripten. We fill in these parameters to ensure
// that when main() returns nothing will get cleaned up so we remain
// able to call the puzzle's various callbacks.
//
// Page loading order:
//
// 1. The browser starts reading *.html (which comes from jspage.pl)
// 2. It finds the <script> tag.  This is marked defer, so the
//    browser will start fetching and parsing it, but not execute it
//    until the page has loaded.
//
// Now the browser is loading *.html and *.js in parallel.  The
// html is rendered as we go, and the js is deferred.
//
// 3. The HTML finishes loading.  The browser is about to fire the
//    `DOMContentLoaded` event (ie `onload`) but before that, it
//    actually runs the deferred JS.  This consists of
//
//    (i) emccpre.js (this file).  This sets up various JS variables
//      including the emscripten Module object, which includes the
//      environment variables and argv seen by main().
//
//    (ii) emscripten's JS.  This starts the WASM loading.
//
// When this JS execution is complete, the browser fires the `onload`
// event.  This is ignored.  It continues loading the WASM.
//
// 4. The WASM loading and initialisation completes.  Emscripten's
//    runtime calls the C `main` to actually start the puzzle.  It
//    then calls initPuzzle, which:
//
//      (a) finds various DOM elements and bind them to variables,
//      which depends on the HTML having loaded (it has).
//
//      (b) makes various `cwrap` calls into the emscripten module to
//      set up hooks; this depends on the emscripten JS having been
//      loaded (it has).

var Module = {
    'preRun': function() {
        // Merge environment variables from HTML script elements.
        // This means you can add something like this to the HTML:
        // <script id="environment" type="application/json">
        //   { "LOOPY_DEFAULT": "20x10t11dh" }
        // </script>
        var envscript, k, v;
        for (envscript of document.querySelectorAll(
            "script#environment, script.environment"))
            for ([k, v] of
                 Object.entries(JSON.parse(envscript.textContent)))
                ENV[k] = v;
    },
    // Pass argv[1] as the fragment identifier (so that permalinks of
    // the form puzzle.html#game-id can launch the specified id).
    'arguments': [decodeURIComponent(location.hash)],
    'noExitRuntime': true
};

// Variables used by js_canvas_find_font_midpoint().
var midpoint_test_str = "ABCDEFGHIKLMNOPRSTUVWXYZ0123456789";
var midpoint_cache = [];

// Variables used by js_activate_timer() and js_deactivate_timer().
var timer;
var timer_reference;

// void timer_callback(double tplus);
//
// Called every frame while timing is active.
var timer_callback;

// The status bar object, if we have one.
var statusbar = document.getElementById("statusbar");

// Currently live blitters. We keep an integer id for each one on the
// JS side; the C side, which expects a blitter to look like a struct,
// simply defines the struct to contain that integer id.
var blittercount = 0;
var blitters = new Map();

// State for the dialog-box mechanism. dlg_dimmer and dlg_form are the
// page-darkening overlay and the actual dialog box respectively;
// dlg_return_funcs is a list of JS functions to be called when the OK
// button is pressed, to pass the results back to C.
var dlg_dimmer = null, dlg_form = null;
var dlg_return_funcs = null;

// The OK and Cancel functions the open dialog was launched with, if
// any, which Return and Escape call too.
var dlg_ok_function = null, dlg_cancel_function = null;

// void dlg_return_sval(int index, const char *val);
// void dlg_return_ival(int index, int val);
//
// C-side entry points called by functions in dlg_return_funcs, to
// pass back the final value in each dialog control.
var dlg_return_sval, dlg_return_ival;

// Callback for reading from a savefile.  This will be filled in with
// a suitable closure by the JS loading code and called by
// js_savefile_read().  This assumes that only one file can be in the
// process of loading at a time.
var savefile_read_callback;

// void prefs_load_callback(midend *me, const char *prefs);
//
// Callback for passing in preferences data retrieved from localStorage.
var prefs_load_callback;

// The <ul> object implementing the game-type drop-down, and a list of
// the sub-lists inside it. Used by js_add_preset().
var gametypelist = document.getElementById("gametype");
var gametypesubmenus = [gametypelist];

// C entry point for miscellaneous events.
var command;

// The <form> encapsulating the menus.  Used by
// js_get_selected_preset() and js_select_preset().
var menuform = document.getElementById("gamemenu");

// The two anchors used to give permalinks to the current puzzle. Used
// by js_update_permalinks().
var permalink_seed = document.getElementById("permalink-seed");
var permalink_desc = document.getElementById("permalink-desc");

// The various buttons. Undo and redo are used by js_enable_undo_redo().
var specific_button = document.getElementById("specific");
var random_button = document.getElementById("random");
var prefs_button = document.getElementById("prefs");
var colours_button = document.getElementById("colours");
var zoomin_button = document.getElementById("zoomin");
var zoomout_button = document.getElementById("zoomout");
var new_button = document.getElementById("new");
var restart_button = document.getElementById("restart");
var undo_button = document.getElementById("undo");
var redo_button = document.getElementById("redo");
var solve_button = document.getElementById("solve");
var save_button = document.getElementById("save");
var load_button = document.getElementById("load");

// A div element enclosing both the puzzle and its status bar, used
// for positioning the resize handle.
var resizable_div = document.getElementById("resizable");

// Alternatively, an extrinsically sized div that we will size the
// puzzle to fit.
var containing_div = document.getElementById("puzzlecanvascontain");

// The current front-end scale factor.  This is how many logical
// pixels (as seen by the mid end and back end) there are to one
// physical pixel in the canvas.  It's applied as a scaling to the
// graphics context and also used to adjust co-ordinates for things
// that don't pass through that scaling.
//
// In order to keep pixel boundaries where the back end expects them
// to be, this is always an integer and at least 1, so it's not
// necessarily the same as window.devicePixelRatio.
var fe_scale = 1;

// Helper function to find the absolute position of a given DOM
// element on a page, by iterating upwards through the DOM finding
// each element's offset from its parent, and thus calculating the
// page-relative position of the target element.
function element_coords(element) {
    var ex = 0, ey = 0;
    while (element.offsetParent) {
        ex += element.offsetLeft;
        ey += element.offsetTop;
        element = element.offsetParent;
    }
    return {x: ex, y:ey};
}

// Helper function which is passed a mouse event object and a DOM
// element, and returns the coordinates of the mouse event relative to
// the top left corner of the element by subtracting element_coords
// from event.page{X,Y}.
function relative_mouse_coords(event, element) {
    var ecoords = element_coords(element);
    return {x: event.pageX - ecoords.x,
            y: event.pageY - ecoords.y};
}

// Higher-level mouse helper function to specifically map mouse
// coordinates into the coordinates on a canvas that appear under it.
// This depends on the details of how a canvas gets scaled by CSS.
function canvas_mouse_coords(event, element) {
    var rcoords = relative_mouse_coords(event, element);
    // Assume that the CSS object-fit property is "fill" (the default).
    var xscale = element.width / element.offsetWidth / fe_scale;
    var yscale = element.height / element.offsetHeight / fe_scale;
    return {x: rcoords.x * xscale, y: rcoords.y * yscale}
}

// Board elements: the parts of the board a puzzle describes through
// draw_element() (see devel.but), such as its tiles, kept here so that
// the page can present the board to assistive technology. A puzzle
// that doesn't call draw_element() leaves all of this unused.
var element_kinds = { 1: "board", 2: "space", 3: "tile", 4: "arrow",
                      5: "pivot" };
// Which way an element with ELEMENT_ORIENTED points, by its two
// direction bits (ELEMENT_DIR_MASK in puzzles.h).
var element_directions = ["up", "right", "down", "left"];

// The direction an element's flags say it points, or null if they
// don't have ELEMENT_ORIENTED.
function element_orientation(flags) {
    return (flags & 8) ? element_directions[(flags >> 4) & 3] : null;
}
var board_elements = {
    // The puzzle, from js_puzzle_info(): { name, can_solve,
    // one_key_shortcuts }.
    puzzle: null,
    // The model as of the latest redraw that ended at rest, or null if
    // the puzzle has sent no elements. The board comes first, then the
    // rest in reading order. Each element is { kind, id, label, rect,
    // page }: rect is in the puzzle's drawing coordinates, and page is
    // the same rectangle in page coordinates, where the canvas is now.
    // An element that shows which way up it is also has orientation:
    // "up", "right", "down" or "left".
    published: null,
    // The game's status (positive once solved) at that redraw.
    status: 0,
    // Whether the latest mouse press had no effect: { no_effect }.
    press_result: null,
    // Functions called as f(published, status) on every publish.
    listeners: [],
    // The elements as the calls since the last board describe them,
    // which may be in between positions during a move animation, each
    // with the order it was first seen in.
    recorded: [],
    next_order: 0
};

function rect_contains(outer, inner) {
    return outer.x <= inner.x && outer.y <= inner.y &&
        inner.x + inner.w <= outer.x + outer.w &&
        inner.y + inner.h <= outer.y + outer.h;
}

// Apply one draw_element() call by devel.but's identity rules: kind
// and id identify an element, a board starts a new board, the latest
// call for an element wins, and a covered element is gone.
function board_element_record(kind, flags, id, label, x, y, w, h) {
    if (board_overlay === null)
        board_overlay_create();
    var element = { kind: element_kinds[kind] || kind, id: id,
                    label: label, rect: { x: x, y: y, w: w, h: h } };
    var orientation = element_orientation(flags);
    if (orientation !== null)
        element.orientation = orientation;
    var same = function(r) {
        return r.element.kind === element.kind && r.element.id === id;
    };
    if (element.kind === "board") {
        board_elements.recorded = [{ element: element, order: 0 }];
        board_elements.next_order = 1;
        return;
    }
    board_elements.recorded = board_elements.recorded.filter(function(r) {
        return same(r) || r.element.rect.w <= 0 || r.element.rect.h <= 0 ||
            !rect_contains(element.rect, r.element.rect);
    });
    var existing = board_elements.recorded.find(same);
    if (existing)
        existing.element = element;
    else
        board_elements.recorded.push(
            { element: element, order: board_elements.next_order++ });
}

// Map a rectangle in the puzzle's drawing coordinates to page
// coordinates: the reverse of canvas_mouse_coords. The canvas's
// width in device pixels over its CSS width accounts for the device
// pixel ratio, and fe_scale for the part of it applied as scaling.
function canvas_page_rect(rect) {
    var origin = element_coords(onscreen_canvas);
    var xscale = onscreen_canvas.offsetWidth * fe_scale / onscreen_canvas.width;
    var yscale = onscreen_canvas.offsetHeight * fe_scale / onscreen_canvas.height;
    return { x: origin.x + rect.x * xscale, y: origin.y + rect.y * yscale,
             w: rect.w * xscale, h: rect.h * yscale };
}

// Called after every redraw. Only at rest does the model describe the
// board as it is, so only then is it published. A completion flash
// moves nothing, and counts as at rest.
function board_elements_end_draw(at_rest, status) {
    if (board_elements.recorded.length === 0)
        return;
    board_announce_drawn();
    if (!at_rest)
        return;
    var sorted = board_elements.recorded.slice().sort(function(a, b) {
        var x = a.element, y = b.element;
        if ((x.kind === "board") !== (y.kind === "board"))
            return x.kind === "board" ? -1 : 1;
        if (x.rect.y !== y.rect.y) return x.rect.y - y.rect.y;
        if (x.rect.x !== y.rect.x) return x.rect.x - y.rect.x;
        return a.order - b.order;
    });
    board_elements.published = sorted.map(function(r) {
        var e = r.element;
        var rect = { x: e.rect.x, y: e.rect.y, w: e.rect.w, h: e.rect.h };
        var published = { kind: e.kind, id: e.id, label: e.label, rect: rect };
        if (e.orientation)
            published.orientation = e.orientation;
        return Object.defineProperty(published, "page",
            { enumerable: true,
              get: function() { return canvas_page_rect(rect); } });
    });
    board_elements.status = status;
    board_overlay_update(board_elements.published);
    for (var i = 0; i < board_elements.listeners.length; i++)
        board_elements.listeners[i](board_elements.published, status);
    board_announce_published(board_elements.published, status);
}

// The accessible board: a labelled table of transparent buttons laid
// over the canvas, for assistive technology, with a row for each row of
// squares and a cell for each square holding its button. A table is
// what lets a screen reader move up and down as well as along a row;
// unlike a grid, it has no keys of its own, so the canvas keeps the
// arrow keys. A button stands for a square, not for what's on it, so
// the same buttons stay in the same cells and only their labels change.
// Pointer events pass through to the canvas, and the canvas stays the
// only Tab stop. It's created on the first board element, so a puzzle
// that sends none leaves the page as it was.
//
// A board with Arrows has them round its squares: the table is then
// (h+2) by (w+2), with the Arrows in the outer ring and its four
// corners empty, so that moving left from a row's first square reaches
// that row's left Arrow. A board with Pivots has them in a second
// table, "Rotations", after the board's, each cell holding two
// buttons, one turning its block each way. Arrows and Pivots are
// placed by their ids, and worded from their places.
var board_overlay = null;

// Called from initPuzzle with a function pressing a button (0 for
// left, 2 for right) at a point in the puzzle's drawing coordinates,
// through the mouse path.
var board_square_press = null;

// The puzzles, by name, whose tiles a press on the accessible board
// doesn't click, because a click there could do something other than
// move that tile: it only says the tile can't move.
var board_tile_presses_send_nothing = ["Sixteen"];

function board_overlay_create() {
    var parent = onscreen_canvas.parentNode;
    var table = document.createElement("div");
    table.id = "puzzleboard";
    table.setAttribute("role", "table");
    parent.insertBefore(table, onscreen_canvas.nextSibling);

    var hint = document.createElement("div");
    hint.id = "puzzlekeyhint";
    hint.className = "visually-hidden";
    hint.textContent = "Use the arrow keys, or press a square on the board.";
    parent.insertBefore(hint, table.nextSibling);
    onscreen_canvas.setAttribute("aria-describedby", hint.id);

    board_overlay = { table: table, hint: hint, row_elements: [],
                      rotations: null };
    board_announce_create();
    board_overlay_name();
    window.addEventListener("resize", board_overlay_fit);
}

// Name the canvas and the board after the puzzle.
function board_overlay_name() {
    var puzzle = board_elements.puzzle;
    if (board_overlay === null || puzzle === null)
        return;
    onscreen_canvas.setAttribute("aria-label",
                                 puzzle.name + ", keyboard play");
    if (board_overlay.columns)
        board_overlay.table.setAttribute(
            "aria-label", puzzle.name + " board, " + board_overlay.columns +
                " by " + board_overlay.rows);
}

// Lay the tables over the canvas's box. Their rows and cells are placed
// in percentages of it, so they follow. The size is the one
// js_canvas_set_size gives the canvas, which holds even while the
// puzzle is still hidden; the position is measured, so it's measured
// again once the puzzle is shown.
function board_overlay_fit() {
    if (board_overlay === null)
        return;
    var dpr = window.devicePixelRatio || 1;
    [board_overlay.table, board_overlay.rotations && board_overlay.rotations.table]
        .forEach(function(table) {
            if (!table)
                return;
            var style = table.style;
            style.left = onscreen_canvas.offsetLeft + "px";
            style.top = onscreen_canvas.offsetTop + "px";
            style.width = onscreen_canvas.width / dpr + "px";
            style.height = onscreen_canvas.height / dpr + "px";
        });
}

// Whether a press on this puzzle's tiles sends nothing.
function board_tile_press_sends_nothing() {
    var puzzle = board_elements.puzzle;
    return puzzle !== null &&
        board_tile_presses_send_nothing.indexOf(puzzle.name) >= 0;
}

// A press on a button of the accessible board: a left click at the
// centre of its element (or a right click, for a Rotations button
// turning clockwise), unless it's a tile of a puzzle whose tile presses
// send nothing, which only says the tile can't move.
function board_square_click(event) {
    var rect = this.board_rect, element = this.board_element;
    if (element && element.kind === "tile" &&
        board_tile_press_sends_nothing()) {
        board_announce(board_spoken_label(element) + " can't move");
        return;
    }
    if (board_square_press !== null && rect)
        board_square_press(Math.floor(rect.x + rect.w / 2),
                           Math.floor(rect.y + rect.h / 2),
                           element, this.board_button || 0);
}

function rect_intersects(a, b) {
    return a.x < b.x + b.w && b.x < a.x + a.w &&
        a.y < b.y + b.h && b.y < a.y + a.h;
}

// How a square is said: its label, "Empty" for the space, or "Tile"
// for a tile without one.
function board_spoken_label(element) {
    return element.kind === "space" ? "Empty" :
        element.label !== null ? element.label : "Tile";
}

// How a square is said in the board's table: an oriented tile with its
// direction after a comma, up included: "7, pointing up".
function board_table_label(element) {
    var spoken = board_spoken_label(element);
    return element.orientation ? spoken + ", pointing " + element.orientation :
        spoken;
}

// How a square is said in an announcement: an oriented tile not
// pointing up with " pointing <direction>", and no comma, so that
// commas only separate tiles: "7 pointing left".
function board_announced_label(element) {
    var spoken = board_spoken_label(element);
    return element.orientation && element.orientation !== "up" ?
        spoken + " pointing " + element.orientation : spoken;
}

// Where each space and tile of a published model sits on the board,
// by row and column counting from 1, in reading order. Each distinct
// left edge on the board is a column, and each distinct top edge a
// row, so this needs no puzzle's rules.
//
// Arrows join them in cells, in the ring round them, from their ids:
// an Arrow's id is its cell in the (h+2) by (w+2) table,
// (y+1)*(w+2) + (x+1), with x from -1 to w and y from -1 to h, so row 0
// is above the squares and column 0 to their left. Pivots are in
// rotations instead, from their ids, y*(w-n+1) + x, their cells in a
// table as many columns wide as there are Pivot centres across. n,
// the block size, is the rows less the Pivot rows, plus 1.
function board_layout(published) {
    var board = published.length > 0 && published[0].kind === "board" ?
        published[0].rect : null;
    var pieces = published.filter(function(e) {
        return (e.kind === "space" || e.kind === "tile") &&
            (board === null || rect_intersects(board, e.rect));
    });
    var distinct = function(values) {
        var seen = [];
        values.forEach(function(v) {
            if (seen.indexOf(v) < 0) seen.push(v);
        });
        return seen.sort(function(a, b) { return a - b; });
    };
    var lefts = distinct(pieces.map(function(e) { return e.rect.x; }));
    var tops = distinct(pieces.map(function(e) { return e.rect.y; }));
    var columns = lefts.length, rows = tops.length;
    var by_place = function(a, b) {
        return a.row !== b.row ? a.row - b.row : a.column - b.column;
    };
    var squares = pieces.map(function(e) {
        return { element: e, row: tops.indexOf(e.rect.y) + 1,
                 column: lefts.indexOf(e.rect.x) + 1 };
    }).sort(by_place);

    var cells = squares.slice(), ring = false;
    if (columns > 0) {
        published.forEach(function(e) {
            if (e.kind !== "arrow")
                return;
            var row = Math.floor(e.id / (columns + 2));
            var column = e.id % (columns + 2);
            var top_or_bottom = row === 0 || row === rows + 1;
            var side = column === 0 || column === columns + 1;
            if (e.id >= 0 && row <= rows + 1 && (top_or_bottom || side) &&
                !(top_or_bottom && side)) {
                cells.push({ element: e, row: row, column: column });
                ring = true;
            }
        });
        cells.sort(by_place);
    }

    var pivots = published.filter(function(e) { return e.kind === "pivot"; });
    var pivot_columns = distinct(pivots.map(function(e) {
        return e.rect.x + e.rect.w / 2;
    })).length;
    var rotations = [], block_size = null;
    if (pivot_columns > 0 && rows > 0) {
        var last = Math.max.apply(null, pivots.map(function(e) { return e.id; }));
        block_size = rows - (Math.floor(last / pivot_columns) + 1) + 1;
        rotations = pivots.map(function(e) {
            return { element: e, row: Math.floor(e.id / pivot_columns) + 1,
                     column: e.id % pivot_columns + 1 };
        }).sort(by_place);
    }
    return { columns: columns, rows: rows, cells: cells, squares: squares,
             ring: ring, rotations: rotations, block_size: block_size };
}

// How a cell of the board's table is said: "7, row 2, column 3",
// "7, pointing left, row 2, column 3", "Empty, row 4, column 4", or an
// Arrow's "Row 2, left", "Column 3, down".
function board_cell_wording(layout, cell) {
    if (cell.element.kind === "arrow") {
        if (cell.row === 0)
            return "Column " + cell.column + ", up";
        if (cell.row === layout.rows + 1)
            return "Column " + cell.column + ", down";
        if (cell.column === 0)
            return "Row " + cell.row + ", left";
        return "Row " + cell.row + ", right";
    }
    return board_table_label(cell.element) + ", row " + cell.row +
        ", column " + cell.column;
}

// How a Pivot is said: "Rows 1 to 2, columns 3 to 4", from its place
// in the Rotations table.
function board_pivot_wording(layout, cell) {
    var n = layout.block_size;
    return "Rows " + cell.row + " to " + (cell.row + n - 1) + ", columns " +
        cell.column + " to " + (cell.column + n - 1);
}

// The table's rows: each row's cells, in reading order. With a ring of
// Arrows, every row has a cell for every column, and the corners, or
// any place with nothing in it, are null. Without, each row has a cell
// for each of its squares.
function board_table_rows(layout) {
    var grid = [], i, r, c;
    if (layout.ring) {
        var at = {};
        layout.cells.forEach(function(cell) {
            at[cell.row + "," + cell.column] = cell;
        });
        for (r = 0; r <= layout.rows + 1; r++) {
            var row = [];
            for (c = 0; c <= layout.columns + 1; c++)
                row.push(at[r + "," + c] || null);
            grid.push(row);
        }
        return grid;
    }
    for (i = 0; i < layout.rows; i++)
        grid.push([]);
    for (i = 0; i < layout.cells.length; i++)
        grid[layout.cells[i].row - 1].push(layout.cells[i]);
    return grid;
}

// Make `table` have as many rows as `count`, each a role="row".
function board_table_resize(table, rows, count) {
    while (rows.length < count) {
        var row = document.createElement("div");
        row.setAttribute("role", "row");
        table.appendChild(row);
        rows.push(row);
    }
    while (rows.length > count)
        table.removeChild(rows.pop());
}

// Bring the tables up to date with a newly published model.
function board_overlay_update(published) {
    if (board_overlay === null || published[0].kind !== "board")
        return;
    var width = onscreen_canvas.width / fe_scale;
    var height = onscreen_canvas.height / fe_scale;
    var layout = board_layout(published);
    var grid = board_table_rows(layout), i;

    board_table_resize(board_overlay.table, board_overlay.row_elements,
                       grid.length);
    for (i = 0; i < grid.length; i++)
        board_overlay_fill_row(board_overlay.row_elements[i], grid[i],
                               width, height, function(cell) {
                                   return [{ label: board_cell_wording(layout, cell),
                                             button: 0 }];
                               });
    board_rotations_update(layout, width, height);

    board_overlay.columns = layout.columns;
    board_overlay.rows = layout.rows;
    board_overlay_name();
    board_overlay_fit();
}

// Bring the Rotations table up to date: created when the board first
// has Pivots, and taken away when it has none. Each cell holds two
// buttons, the left half of the Pivot turning its block anticlockwise
// (a left click) and the right half clockwise (a right click).
function board_rotations_update(layout, width, height) {
    var rotations = board_overlay.rotations;
    if (layout.rotations.length === 0) {
        if (rotations !== null) {
            rotations.table.parentNode.removeChild(rotations.table);
            board_overlay.rotations = null;
        }
        return;
    }
    if (rotations === null) {
        var table = document.createElement("div");
        table.id = "puzzlerotations";
        table.setAttribute("role", "table");
        table.setAttribute("aria-label", "Rotations");
        board_overlay.table.parentNode.insertBefore(
            table, board_overlay.table.nextSibling);
        rotations = board_overlay.rotations = { table: table, row_elements: [] };
    }
    var grid = [];
    layout.rotations.forEach(function(cell) {
        if (grid.length < cell.row)
            grid.push([]);
        grid[grid.length - 1].push(cell);
    });
    board_table_resize(rotations.table, rotations.row_elements, grid.length);
    for (var i = 0; i < grid.length; i++)
        board_overlay_fill_row(rotations.row_elements[i], grid[i],
                               width, height, function(cell) {
                                   var said = board_pivot_wording(layout, cell);
                                   return [{ label: said + ", anticlockwise", button: 0 },
                                           { label: said + ", clockwise", button: 2 }];
                               });
}

// Bring one row up to date with its cells, each a layout cell or null
// for an empty one. The row spans the table's width and its cells'
// height, and each cell sits over its element within the row. Each
// cell holds the buttons buttons(cell) describes, as { label, button },
// side by side and together filling it; an empty cell holds none.
function board_overlay_fill_row(row, cells, width, height, buttons) {
    var top = null, bottom = null, i;
    for (i = 0; i < cells.length; i++) {
        if (cells[i] === null)
            continue;
        var r = cells[i].element.rect;
        top = top === null ? r.y : Math.min(top, r.y);
        bottom = bottom === null ? r.y + r.h : Math.max(bottom, r.y + r.h);
    }
    if (top === null)
        top = bottom = 0;
    var span = bottom - top || 1;
    row.style.top = top / height * 100 + "%";
    row.style.height = span / height * 100 + "%";

    while (row.childNodes.length < cells.length) {
        var cell = document.createElement("div");
        cell.setAttribute("role", "cell");
        row.appendChild(cell);
    }
    while (row.childNodes.length > cells.length)
        row.removeChild(row.lastChild);

    for (i = 0; i < cells.length; i++) {
        var c = row.childNodes[i];
        var wanted = cells[i] === null ? [] : buttons(cells[i]);
        while (c.childNodes.length < wanted.length) {
            var button = document.createElement("button");
            button.type = "button";
            button.setAttribute("tabindex", "-1");
            button.onclick = board_square_click;
            c.appendChild(button);
        }
        while (c.childNodes.length > wanted.length)
            c.removeChild(c.lastChild);
        if (cells[i] === null) {
            c.style.left = c.style.top = "0";
            c.style.width = c.style.height = "0";
            continue;
        }
        var element = cells[i].element, rect = element.rect;
        for (var j = 0; j < wanted.length; j++) {
            var b = c.childNodes[j];
            b.board_rect = rect;
            b.board_element = element;
            b.board_button = wanted[j].button;
            if (b.getAttribute("aria-label") !== wanted[j].label)
                b.setAttribute("aria-label", wanted[j].label);
            if (wanted.length > 1) {
                b.style.left = j / wanted.length * 100 + "%";
                b.style.width = 100 / wanted.length + "%";
            }
        }
        c.style.left = rect.x / width * 100 + "%";
        c.style.width = rect.w / width * 100 + "%";
        c.style.top = (rect.y - top) / span * 100 + "%";
        c.style.height = rect.h / span * 100 + "%";
    }
}

// Announcements: what an action changed on the board, said through a
// live region next to the status bar. Each call into C that can change
// the game is begun as a pending action, with the board as it was
// published before it. The action is worded once the board is next
// published at rest, from the boards before and after, and forgotten
// if C did nothing with it. All the wording is here: the puzzle only
// describes its board, and its status text is quoted as it is.
var board_announcer = {
    // The live region, created with the accessible board.
    region: null,
    // The text waiting for the next animation frame to be set, so that
    // the first announcement and a repeated one are both heard.
    queued: null,
    frame: null,
    // The action waiting to be announced: { action, before,
    // was_solved, draws, square }. The page starts by announcing its
    // first board.
    pending: { action: "arrival", before: null, was_solved: false,
               draws: 0 },
    // A pending action still animating when another began. The midend
    // finishes its animation during the new call, and the board it
    // publishes then is this action's.
    superseded: null
};

function board_announce(text) {
    var a = board_announcer;
    if (a.region === null)
        return;
    if (a.frame === null && a.region.ready && a.region.textContent !== text) {
        a.region.textContent = text;
        return;
    }
    // Before the region has been in the page for a frame, or to say the
    // same text again, it's set on the next frame. Clearing it first
    // makes a repeat a change the screen reader hears.
    if (a.frame === null && a.region.ready)
        a.region.textContent = "";
    a.queued = text;
    if (a.frame === null)
        a.frame = window.requestAnimationFrame(board_announce_frame);
}

function board_announce_frame() {
    var a = board_announcer;
    a.frame = null;
    a.region.ready = true;
    if (a.queued !== null)
        a.region.textContent = a.queued;
    a.queued = null;
}

function board_announce_create() {
    var region = document.createElement("div");
    region.id = "announcer";
    region.className = "visually-hidden";
    region.setAttribute("aria-live", "assertive");
    region.setAttribute("aria-atomic", "true");
    region.ready = false;
    if (statusbar !== null)
        statusbar.parentNode.insertBefore(region, statusbar.nextSibling);
    else
        board_overlay.table.parentNode.insertBefore(
            region, board_overlay.hint.nextSibling);
    board_announcer.region = region;
    if (board_announcer.frame === null)
        board_announcer.frame =
            window.requestAnimationFrame(board_announce_frame);
}

// Begin an action ("move", "undo", "redo", "new_game", "restart",
// "solve" or "load") just before calling into C for it. square is the
// square of the accessible board pressed, if any.
function board_announce_begin(action, square) {
    var a = board_announcer;
    if (board_overlay === null)
        return;
    // An action can only still be pending while its move animates.
    a.superseded = a.pending;
    a.pending = { action: action, before: board_elements.published,
                  was_solved: board_elements.status > 0, draws: 0,
                  square: square };
}

// End the call into C. If it had no effect, or drew nothing, the
// action is forgotten, and one it superseded is still pending. A
// restart from the start draws nothing but is still announced.
function board_announce_end(effect, no_effect) {
    var a = board_announcer, p = a.pending;
    if (board_overlay === null || p === null)
        return;
    if (effect && p.draws === 0 && p.action === "restart") {
        a.pending = null;
        board_announce_word(p, board_elements.published,
                            board_elements.status);
    } else if (!effect || p.draws === 0) {
        a.pending = a.superseded;
        if (no_effect && p.square)
            board_announce(p.square.kind === "space" ? "Nothing to move" :
                           board_spoken_label(p.square) + " can't move");
    } else if (a.superseded !== null) {
        // Its animation wasn't finished, so this action takes it over.
        p.before = a.superseded.before;
        p.was_solved = a.superseded.was_solved;
    }
    a.superseded = null;
}

// Called for every redraw, and with the model after each publish.
function board_announce_drawn() {
    if (board_announcer.pending !== null)
        board_announcer.pending.draws++;
}

function board_announce_published(published, status) {
    var a = board_announcer, p = a.superseded;
    if (p !== null) {
        // The superseded action's animation finished: its board is this
        // one, and the new action starts from it.
        a.superseded = null;
        board_announce_word(p, published, status);
        a.pending.before = published;
        a.pending.was_solved = status > 0;
        a.pending.draws = 0;
        return;
    }
    p = a.pending;
    if (p === null)
        return;
    a.pending = null;
    board_announce_word(p, published, status);
}

function board_announce_word(p, after, status) {
    var redid = p.action === "redo" ? board_history_current() : null;
    var text = board_announcement(p.action, redid, board_elements.puzzle.name,
                                  statusbar !== null ? statusbar.textContent : "",
                                  p.before || [], after,
                                  status > 0 && !p.was_solved);
    if (text !== null)
        board_announce(text);
}

// The action a key on the canvas runs in the midend rather than the
// puzzle, mirroring the key mapping in key() in emcc.c and
// midend_process_key(), which turns Ctrl+letter into a control
// character and ignores Shift. (A puzzle that uses one of these keys
// itself takes it first; Fifteen uses none.) Any other key is a move.
function board_key_action(event) {
    var key = event.key, ctrl = event.ctrlKey, c;
    var puzzle = board_elements.puzzle;
    if (ctrl && event.shiftKey && (key === "Z" || key === "z"))
        return "redo";
    if (key && key.length === 1 && key.charCodeAt(0) < 0x80)
        c = key.charCodeAt(0);
    else if (!key && event.char && event.char.length === 1)
        c = event.char.charCodeAt(0) & 0xFF;
    else
        return "move";
    if (ctrl) {
        if (c < 0x40 || c >= 0x80)
            return "move";
        c &= 0x1F;
    }
    var letter = function(l) {
        return puzzle.one_key_shortcuts &&
            (c === l.charCodeAt(0) || c === l.toUpperCase().charCodeAt(0));
    };
    if (letter("n") || c === 0x0E)
        return "new_game";
    if (letter("u") || c === 0x2A || c === 0x1A || c === 0x1F)
        return "undo";
    if (letter("r") || c === 0x23 || c === 0x12 || c === 0x19)
        return "redo";
    if (puzzle.can_solve && c === 0x13)
        return "solve";
    return "move";
}

// Whether the mouse press just sent was understood but had no effect.
function board_press_had_no_effect() {
    var result = board_elements.press_result;
    return result !== null && result.no_effect;
}

// Called from initPuzzle with a function returning the saved game, as
// the Save button gives it.
var board_save_file = null;

// What the last move done or redone was ("move", "solve" or
// "restart"), from the undo history in the saved game: its MOVE, SOLVE
// and RESTART records, and STATEPOS, 1 at the start of the history.
function board_history_current() {
    var text = board_save_file !== null ? board_save_file() : "";
    var entries = [], position = null, i = 0;
    var read = function(terminator) {
        var end = text.indexOf(terminator, i);
        if (end < 0)
            return null;
        var s = text.substring(i, end);
        i = end + 1;
        return s;
    };
    while (i < text.length) {
        var key = read(":"), length = key === null ? null : read(":");
        if (length === null || !/^[0-9]+$/.test(length))
            return null;
        // The length counts bytes, and these records' values are ASCII;
        // any others are skipped by their encoded length.
        var start = i, bytes = parseInt(length, 10);
        while (bytes > 0 && i < text.length) {
            var code = text.charCodeAt(i++);
            bytes -= code < 0x80 ? 1 : code < 0x800 ? 2 :
                code >= 0xD800 && code < 0xDC00 ? (i++, 4) : 3;
        }
        var value = text.substring(start, i);
        i++;
        key = key.trim();
        if (key === "STATEPOS")
            position = parseInt(value, 10);
        else if (key === "MOVE")
            entries.push("move");
        else if (key === "SOLVE")
            entries.push("solve");
        else if (key === "RESTART")
            entries.push("restart");
    }
    return position !== null && position >= 2 ?
        entries[position - 2] : null;
}

// The whole announcement for an action, from the boards before and
// after it, or null if there's nothing to say. A move, undo or redo
// says only what moved, adding "Solved." and the status text if the
// game became solved. Any other action, and the redo of a solve or a
// restart, says the action, the board's name, its layout and the
// status text.
function board_announcement(action, redid, puzzle, status, before, after,
                            became_solved) {
    var moved = board_moves(before, after);
    var solved = became_solved ? board_joined(["Solved.", status]) : null;
    var described = function(action) {
        var layout = board_layout(after);
        var wording = action === "new_game" ? "New game." :
            action === "restart" ? "Restarted." :
            action === "solve" ? "Solved by computer." : puzzle + ".";
        var name = layout.squares.length === 0 ? puzzle + " board" :
            puzzle + " board, " + layout.columns + " by " + layout.rows;
        return board_joined([wording, name + ".", board_layout_text(layout),
                             status]);
    };
    switch (action) {
      case "move":
        return moved === null ? null : board_joined([moved, solved]);
      case "undo":
        return board_joined(["Undo.", moved, solved]);
      case "redo":
        if (redid === "solve" || redid === "restart")
            return board_joined(["Redo.", described(redid)]);
        return board_joined(["Redo.", moved, solved]);
      default:
        return described(action);
    }
}

// The non-empty parts, as one announcement.
function board_joined(parts) {
    return parts.filter(function(part) {
        return part !== null && part !== "";
    }).join(" ");
}

// "Row 1: 1, 2, 3, 4. Row 2: ...", each square by its label and the
// space as "Empty", in reading order: squares only, never Arrows, and
// "Rotations after the tiles." after them when the board has Pivots.
// Null for an empty layout.
function board_layout_text(layout) {
    var rows = [], i;
    for (i = 0; i < layout.squares.length; i++) {
        var cell = layout.squares[i];
        if (rows.length === 0 || rows[rows.length - 1].row !== cell.row)
            rows.push({ row: cell.row, labels: [] });
        rows[rows.length - 1].labels.push(board_announced_label(cell.element));
    }
    if (rows.length === 0)
        return null;
    return board_joined([rows.map(function(row) {
        return "Row " + row.row + ": " + row.labels.join(", ") + ".";
    }).join(" "), layout.rotations.length > 0 ?
                         "Rotations after the tiles." : null]);
}

// "5", "5 and 6", "5, 6 and 7".
function board_list(names) {
    if (names.length < 2)
        return names.length ? names[0] : "";
    return names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
}

// What moved between two published models: a row or column shift on a
// board with Arrows, a block's rotation on a board with Pivots, or else
// the tiles that moved.
function board_moves(before, after) {
    var has = function(kind) {
        return after.some(function(e) { return e.kind === kind; });
    };
    if (has("arrow")) {
        var shift = board_shift(before, after);
        if (shift !== null)
            return shift;
    }
    if (has("pivot"))
        return board_rotation(before, after);
    return board_tile_moves(before, after);
}

// The tiles of a published model, each tile's rectangle by its kind and
// id, the first for any repeated.
function board_tile_rects(model) {
    var rects = {};
    model.forEach(function(e) {
        var key = e.kind + " " + e.id;
        if (e.kind === "tile" && !(key in rects))
            rects[key] = e.rect;
    });
    return rects;
}

// A row or column of tiles shifted, wrapping round: "Row 2 moved left.
// 6, 7, 8, 5.", the line's labels in reading order after the move.
// Null unless every tile that moved stayed in one row, or one column.
// Most tiles move one step; the one that wraps moves the other way, so
// the way is the one most moved.
function board_shift(before, after) {
    var old = board_tile_rects(before);
    var key = function(e) { return e.kind + " " + e.id; };
    var moved = after.filter(function(e) {
        var from = old[key(e)];
        return e.kind === "tile" && from &&
            (from.x !== e.rect.x || from.y !== e.rect.y);
    });
    if (moved.length < 2)
        return null;
    var squares = board_layout(after).squares;
    var cell = squares.find(function(c) { return key(c.element) === key(moved[0]); });
    if (!cell)
        return null;
    var same = function(axis) {
        var values = [];
        moved.forEach(function(e) {
            [e.rect[axis], old[key(e)][axis]].forEach(function(v) {
                if (values.indexOf(v) < 0) values.push(v);
            });
        });
        return values.length === 1;
    };
    var most = function(axis) {
        return moved.filter(function(e) {
            return e.rect[axis] < old[key(e)][axis];
        }).length * 2 > moved.length;
    };
    var line = function(field, value) {
        return squares.filter(function(c) { return c[field] === value; })
            .map(function(c) { return board_announced_label(c.element); })
            .join(", ") + ".";
    };
    if (same("y"))
        return "Row " + cell.row + " moved " + (most("x") ? "left" : "right") +
            ". " + line("row", cell.row);
    if (same("x"))
        return "Column " + cell.column + " moved " + (most("y") ? "up" : "down") +
            ". " + line("column", cell.column);
    return null;
}

// A block of tiles rotated: "Rotated anticlockwise. 2, 6, 1, 5.", the
// block's labels in reading order after the move, each oriented tile
// not pointing up with " pointing <direction>". A tile's id may be its
// square's, so the move is found from what each square shows: the one
// block, at a Pivot, whose squares hold the block before turned a
// quarter, with every other square unchanged. Null if no square
// changed, or no block turned.
function board_rotation(before, after) {
    var layout = board_layout(after), n = layout.block_size;
    if (n === null || n < 2)
        return null;
    var grid = function(squares) {
        var shows = {};
        squares.forEach(function(c) {
            var place = c.row + "," + c.column;
            if (!(place in shows))
                shows[place] = { label: c.element.label,
                                 orientation: c.element.orientation || null };
        });
        return shows;
    };
    var old = grid(board_layout(before).squares), now = grid(layout.squares);
    var places = Object.keys(now);
    if (places.length !== Object.keys(old).length ||
        !places.every(function(p) { return p in old; }))
        return null;
    var differs = function(a, b) {
        return a.label !== b.label || a.orientation !== b.orientation;
    };
    var changed = places.filter(function(p) { return differs(old[p], now[p]); });
    if (changed.length === 0)
        return null;
    // A tile's direction after a quarter turn.
    var turned = function(orientation, clockwise) {
        var i = element_directions.indexOf(orientation);
        return i < 0 ? null : element_directions[(i + (clockwise ? 1 : 3)) % 4];
    };
    for (var k = 0; k < layout.rotations.length; k++) {
        var pivot = layout.rotations[k], block = [], i, j;
        for (i = 0; i < n; i++)
            for (j = 0; j < n; j++)
                block.push((pivot.row + i) + "," + (pivot.column + j));
        if (!changed.every(function(p) { return block.indexOf(p) >= 0; }) ||
            !block.every(function(p) { return p in now; }))
            continue;
        for (var way = 0; way < 2; way++) {
            var clockwise = way === 1, matches = true;
            for (i = 0; i < n && matches; i++) {
                for (j = 0; j < n && matches; j++) {
                    // Where the tile now at (i, j) came from.
                    var fi = clockwise ? n - 1 - j : j;
                    var fj = clockwise ? i : n - 1 - i;
                    var was = old[(pivot.row + fi) + "," + (pivot.column + fj)];
                    var is = now[(pivot.row + i) + "," + (pivot.column + j)];
                    matches = was !== undefined && is !== undefined &&
                        is.label === was.label &&
                        is.orientation === turned(was.orientation, clockwise);
                }
            }
            if (!matches)
                continue;
            var labels = block.map(function(p) {
                var c = layout.squares.find(function(c) {
                    return c.row + "," + c.column === p;
                });
                return board_announced_label(c.element);
            });
            return "Rotated " + (clockwise ? "clockwise" : "anticlockwise") +
                ". " + labels.join(", ") + ".";
        }
    }
    return null;
}

// The tiles that moved between two published models, and which way:
// "7 moved left.", "5, 6 and 7 moved left.", "5 and 6 moved." or
// "14 tiles moved.". Null if no tile moved.
function board_tile_moves(before, after) {
    var old = {}, moved = [], i;
    var key = function(e) { return e.kind + " " + e.id; };
    for (i = 0; i < before.length; i++)
        if (before[i].kind === "tile" && !(key(before[i]) in old))
            old[key(before[i])] = before[i].rect;
    // after is in reading order.
    for (i = 0; i < after.length; i++) {
        var e = after[i], from = old[key(after[i])];
        if (e.kind === "tile" && from &&
            (from.x !== e.rect.x || from.y !== e.rect.y))
            moved.push({ element: e, from: from });
    }
    if (moved.length === 0)
        return null;
    if (moved.length >= 4)
        return moved.length + " tiles moved.";

    var direction = function(m) {
        var dx = m.element.rect.x - m.from.x, dy = m.element.rect.y - m.from.y;
        return dy === 0 ? (dx < 0 ? "left" : "right") :
            dx === 0 ? (dy < 0 ? "up" : "down") : null;
    };
    var way = direction(moved[0]), names;
    var horizontal = way === "left" || way === "right";
    var line = moved.every(function(m) {
        return direction(m) === way && (horizontal ? m.from.y === moved[0].from.y :
                                         m.from.x === moved[0].from.x);
    });
    if (way === null || !line) {
        names = moved.map(function(m) { return board_spoken_label(m.element); });
        return board_list(names) + " moved.";
    }
    // The leading tile first.
    var lead = { left: function(r) { return r.x; },
                 right: function(r) { return -r.x; },
                 up: function(r) { return r.y; },
                 down: function(r) { return -r.y; } }[way];
    names = moved.slice().sort(function(a, b) {
        return lead(a.element.rect) - lead(b.element.rect);
    }).map(function(m) { return board_spoken_label(m.element); });
    return board_list(names) + " moved " + way + ".";
}

// The board style, and the Modern look of board elements. Under
// Classic, every board element is declined, so the puzzle draws
// exactly what it always has. Under Modern, the page draws a
// puzzle's board elements itself, flat, in colours it chooses by the
// element's kind, never by the puzzle's colour index, for the board's
// appearance: light or dark, as the browser prefers or as the player
// chooses. Both choices are the same for every puzzle on the site.
var board_style = {
    // "modern" or "classic".
    style: "modern",
    // "system" (follow prefers-color-scheme), "light" or "dark".
    appearance: "system",
    // The Colour Preset, one of board_colour_presets.
    preset: "standard",
    // Whether the puzzle has sent a board element yet. Until then,
    // nothing tells us it has a board we can draw.
    converted: false,
    // Whether the latest fill of the whole canvas was in colour 0,
    // because it came before we knew the puzzle was converted.
    surround_stale: false,
    // A restyle has been asked for and not yet run.
    restyle_queued: false,
    // The latest Board's rectangle, and each Tile's since, by id, in the
    // puzzle's drawing coordinates: where Arrows and Pivots sit.
    board_rect: null,
    tile_rects: {},
    // This puzzle's Custom Colours, from custom_colours_parse(): for
    // each appearance, the colours the player has replaced, by name,
    // as #rrggbb.
    custom: { light: {}, dark: {} }
};
var board_style_key = "puzzles board style";
var board_appearance_key = "puzzles appearance";
var board_colour_preset_key = "puzzles colour preset";
// The Colour Presets, as the View menu orders them. Each replaces the
// Modern defaults under Modern only; Custom Colours still win, and so do
// forced colours where there are none.
var board_colour_presets = ["standard", "high-contrast", "yellow-on-black",
                            "colour-blind-safe"];

// Default element colours, as #rrggbb, by puzzle name, Colour Preset
// (board_colour_presets), appearance ("light" or "dark"), contrast
// ("normal", or "more" for prefers-contrast: more) and colour name.
// They're copied from the Mac app's resolved Modern colours for each
// preset, Increase Contrast included, in mac/WebTests/fixtures/
// fifteen-presets.json (and Sixteen's in sixteen-presets.json); don't
// edit them by hand. "background" is the
// canvas around the board. "odd-tiles" and "even-tiles" are the tiles
// with odd and even numbers, as the Mac colours them. "flash" and
// "flash-alternate" are the two phases of a completion flash, the Mac's
// "Flash light" and "Flash dark". A puzzle with Arrows, Pivots, oriented
// Tiles or a keyboard cursor drawn as elements also has "arrows",
// "pivots", "orientation-marks" and "cursor", copied the same way; a
// puzzle without one leaves that element, or that mark, to itself.
var element_colour_defaults = {
    "Fifteen": {
        "standard": {
            light: {
                normal: { "background": "#f5f5f7", "board": "#8a8a8f",
                          "spaces": "#8a8a8f", "odd-tiles": "#f5f5f7",
                          "even-tiles": "#f5f5f7", "tile-numbers": "#1d1d1f",
                          "flash": "#86868b", "flash-alternate": "#3a3a3c" },
                more: { "background": "#ffffff", "board": "#86868b",
                        "spaces": "#86868b", "odd-tiles": "#ffffff",
                        "even-tiles": "#ffffff", "tile-numbers": "#000000",
                        "flash": "#6e6e73", "flash-alternate": "#242426" }
            },
            dark: {
                normal: { "background": "#1c1c1e", "board": "#6e6e73",
                          "spaces": "#6e6e73", "odd-tiles": "#1c1c1e",
                          "even-tiles": "#1c1c1e", "tile-numbers": "#f2f2f7",
                          "flash": "#c7c7cc", "flash-alternate": "#6c6c70" },
                more: { "background": "#0f0f10", "board": "#6c6c70",
                        "spaces": "#6c6c70", "odd-tiles": "#0f0f10",
                        "even-tiles": "#0f0f10", "tile-numbers": "#ffffff",
                        "flash": "#f2f2f7", "flash-alternate": "#7c7c80" }
            }
        },
        "high-contrast": {
            light: {
                normal: { "background": "#ffffff", "board": "#000000",
                          "spaces": "#000000", "odd-tiles": "#ffffff",
                          "even-tiles": "#ffffff", "tile-numbers": "#000000",
                          "flash": "#767676", "flash-alternate": "#000000" },
                more: { "background": "#ffffff", "board": "#000000",
                        "spaces": "#000000", "odd-tiles": "#ffffff",
                        "even-tiles": "#ffffff", "tile-numbers": "#000000",
                        "flash": "#767676", "flash-alternate": "#000000" }
            },
            dark: {
                normal: { "background": "#000000", "board": "#ffffff",
                          "spaces": "#ffffff", "odd-tiles": "#000000",
                          "even-tiles": "#000000", "tile-numbers": "#ffffff",
                          "flash": "#ffffff", "flash-alternate": "#767676" },
                more: { "background": "#000000", "board": "#ffffff",
                        "spaces": "#ffffff", "odd-tiles": "#000000",
                        "even-tiles": "#000000", "tile-numbers": "#ffffff",
                        "flash": "#ffffff", "flash-alternate": "#767676" }
            }
        },
        "yellow-on-black": {
            light: {
                normal: { "background": "#000000", "board": "#ffff00",
                          "spaces": "#ffff00", "odd-tiles": "#000000",
                          "even-tiles": "#000000", "tile-numbers": "#ffff00",
                          "flash": "#ffff00", "flash-alternate": "#707000" },
                more: { "background": "#000000", "board": "#ffff00",
                        "spaces": "#ffff00", "odd-tiles": "#000000",
                        "even-tiles": "#000000", "tile-numbers": "#ffff00",
                        "flash": "#ffff00", "flash-alternate": "#707000" }
            },
            dark: {
                normal: { "background": "#000000", "board": "#ffff00",
                          "spaces": "#ffff00", "odd-tiles": "#000000",
                          "even-tiles": "#000000", "tile-numbers": "#ffff00",
                          "flash": "#ffff00", "flash-alternate": "#707000" },
                more: { "background": "#000000", "board": "#ffff00",
                        "spaces": "#ffff00", "odd-tiles": "#000000",
                        "even-tiles": "#000000", "tile-numbers": "#ffff00",
                        "flash": "#ffff00", "flash-alternate": "#707000" }
            }
        },
        "colour-blind-safe": {
            light: {
                normal: { "background": "#f5f5f7", "board": "#8a8a8f",
                          "spaces": "#8a8a8f", "odd-tiles": "#f5f5f7",
                          "even-tiles": "#f5f5f7", "tile-numbers": "#1d1d1f",
                          "flash": "#86868b", "flash-alternate": "#3a3a3c" },
                more: { "background": "#ffffff", "board": "#86868b",
                        "spaces": "#86868b", "odd-tiles": "#ffffff",
                        "even-tiles": "#ffffff", "tile-numbers": "#000000",
                        "flash": "#6e6e73", "flash-alternate": "#242426" }
            },
            dark: {
                normal: { "background": "#1c1c1e", "board": "#6e6e73",
                          "spaces": "#6e6e73", "odd-tiles": "#1c1c1e",
                          "even-tiles": "#1c1c1e", "tile-numbers": "#f2f2f7",
                          "flash": "#c7c7cc", "flash-alternate": "#6c6c70" },
                more: { "background": "#0f0f10", "board": "#6c6c70",
                        "spaces": "#6c6c70", "odd-tiles": "#0f0f10",
                        "even-tiles": "#0f0f10", "tile-numbers": "#ffffff",
                        "flash": "#f2f2f7", "flash-alternate": "#7c7c80" }
            }
        }
    },
    "Sixteen": {
        "standard": {
            light: {
                normal: { "background": "#f5f5f7", "board": "#8a8a8f",
                          "spaces": "#8a8a8f", "odd-tiles": "#f5f5f7",
                          "even-tiles": "#f5f5f7", "tile-numbers": "#1d1d1f",
                          "flash": "#86868b", "flash-alternate": "#3a3a3c",
                          "arrows": "#1d1d1f", "cursor": "#0a3380" },
                more: { "background": "#ffffff", "board": "#86868b",
                        "spaces": "#86868b", "odd-tiles": "#ffffff",
                        "even-tiles": "#ffffff", "tile-numbers": "#000000",
                        "flash": "#6e6e73", "flash-alternate": "#242426",
                        "arrows": "#000000", "cursor": "#001a4d" }
            },
            dark: {
                normal: { "background": "#1c1c1e", "board": "#6e6e73",
                          "spaces": "#6e6e73", "odd-tiles": "#1c1c1e",
                          "even-tiles": "#1c1c1e", "tile-numbers": "#f2f2f7",
                          "flash": "#c7c7cc", "flash-alternate": "#6c6c70",
                          "arrows": "#f2f2f7", "cursor": "#9ecfff" },
                more: { "background": "#0f0f10", "board": "#6c6c70",
                        "spaces": "#6c6c70", "odd-tiles": "#0f0f10",
                        "even-tiles": "#0f0f10", "tile-numbers": "#ffffff",
                        "flash": "#f2f2f7", "flash-alternate": "#7c7c80",
                        "arrows": "#ffffff", "cursor": "#e6f2ff" }
            }
        },
        "high-contrast": {
            light: {
                normal: { "background": "#ffffff", "board": "#000000",
                          "spaces": "#000000", "odd-tiles": "#ffffff",
                          "even-tiles": "#ffffff", "tile-numbers": "#000000",
                          "flash": "#767676", "flash-alternate": "#000000",
                          "arrows": "#767676", "cursor": "#2f7cf6" },
                more: { "background": "#ffffff", "board": "#000000",
                        "spaces": "#000000", "odd-tiles": "#ffffff",
                        "even-tiles": "#ffffff", "tile-numbers": "#000000",
                        "flash": "#767676", "flash-alternate": "#000000",
                        "arrows": "#767676", "cursor": "#2f7cf6" }
            },
            dark: {
                normal: { "background": "#000000", "board": "#ffffff",
                          "spaces": "#ffffff", "odd-tiles": "#000000",
                          "even-tiles": "#000000", "tile-numbers": "#ffffff",
                          "flash": "#ffffff", "flash-alternate": "#767676",
                          "arrows": "#767676", "cursor": "#2f7cf6" },
                more: { "background": "#000000", "board": "#ffffff",
                        "spaces": "#ffffff", "odd-tiles": "#000000",
                        "even-tiles": "#000000", "tile-numbers": "#ffffff",
                        "flash": "#ffffff", "flash-alternate": "#767676",
                        "arrows": "#767676", "cursor": "#2f7cf6" }
            }
        },
        "yellow-on-black": {
            light: {
                normal: { "background": "#000000", "board": "#ffff00",
                          "spaces": "#ffff00", "odd-tiles": "#000000",
                          "even-tiles": "#000000", "tile-numbers": "#ffff00",
                          "flash": "#ffff00", "flash-alternate": "#707000",
                          "arrows": "#ffff00", "cursor": "#c000c0" },
                more: { "background": "#000000", "board": "#ffff00",
                        "spaces": "#ffff00", "odd-tiles": "#000000",
                        "even-tiles": "#000000", "tile-numbers": "#ffff00",
                        "flash": "#ffff00", "flash-alternate": "#707000",
                        "arrows": "#ffff00", "cursor": "#c000c0" }
            },
            dark: {
                normal: { "background": "#000000", "board": "#ffff00",
                          "spaces": "#ffff00", "odd-tiles": "#000000",
                          "even-tiles": "#000000", "tile-numbers": "#ffff00",
                          "flash": "#ffff00", "flash-alternate": "#707000",
                          "arrows": "#ffff00", "cursor": "#c000c0" },
                more: { "background": "#000000", "board": "#ffff00",
                        "spaces": "#ffff00", "odd-tiles": "#000000",
                        "even-tiles": "#000000", "tile-numbers": "#ffff00",
                        "flash": "#ffff00", "flash-alternate": "#707000",
                        "arrows": "#ffff00", "cursor": "#c000c0" }
            }
        },
        "colour-blind-safe": {
            light: {
                normal: { "background": "#f5f5f7", "board": "#8a8a8f",
                          "spaces": "#8a8a8f", "odd-tiles": "#f5f5f7",
                          "even-tiles": "#f5f5f7", "tile-numbers": "#1d1d1f",
                          "flash": "#86868b", "flash-alternate": "#3a3a3c",
                          "arrows": "#1d1d1f", "cursor": "#0a3380" },
                more: { "background": "#ffffff", "board": "#86868b",
                        "spaces": "#86868b", "odd-tiles": "#ffffff",
                        "even-tiles": "#ffffff", "tile-numbers": "#000000",
                        "flash": "#6e6e73", "flash-alternate": "#242426",
                        "arrows": "#000000", "cursor": "#001a4d" }
            },
            dark: {
                normal: { "background": "#1c1c1e", "board": "#6e6e73",
                          "spaces": "#6e6e73", "odd-tiles": "#1c1c1e",
                          "even-tiles": "#1c1c1e", "tile-numbers": "#f2f2f7",
                          "flash": "#c7c7cc", "flash-alternate": "#6c6c70",
                          "arrows": "#f2f2f7", "cursor": "#9ecfff" },
                more: { "background": "#0f0f10", "board": "#6c6c70",
                        "spaces": "#6c6c70", "odd-tiles": "#0f0f10",
                        "even-tiles": "#0f0f10", "tile-numbers": "#ffffff",
                        "flash": "#f2f2f7", "flash-alternate": "#7c7c80",
                        "arrows": "#ffffff", "cursor": "#e6f2ff" }
            }
        }
    }
};

// Under forced-colors: active, each colour name's default is a CSS
// system colour instead, and the colour name it's drawn on top of, if
// any, in case the system colour isn't opaque. A label is drawn on top
// of its own element's body instead (element_colour's `under`).
var element_system_colours = {
    "background":   { system: "Canvas" },
    "board":        { system: "Canvas" },
    "spaces":       { system: "Canvas" },
    "odd-tiles":    { system: "ButtonFace", over: "spaces" },
    "even-tiles":   { system: "ButtonFace", over: "spaces" },
    "tile-numbers": { system: "ButtonText", over: "even-tiles" },
    "flash":        { system: "Highlight", over: "spaces" },
    "arrows":       { system: "ButtonText", over: "background" },
    "pivots":       { system: "ButtonText", over: "odd-tiles" },
    "orientation-marks": { system: "ButtonText", over: "odd-tiles" },
    "cursor":       { system: "Highlight", over: "spaces" }
};

// The element colour an element of `kind` with this id is drawn in. A
// tile's id is its number, and odd and even tiles have their own
// colours, as on the Mac.
function element_body_colour(kind, id) {
    if (kind === "tile")
        return id % 2 !== 0 ? "odd-tiles" : "even-tiles";
    return { board: "board", space: "spaces" }[kind];
}
// The element colour for an element's label.
var element_label_colour = "tile-numbers";

// The element colour an element in a completion flash is drawn in, by
// its flags (ELEMENT_FLASH and ELEMENT_FLASH_ALT in puzzles.h), or null
// for an element at rest. Under forced colours, the alternate phase is
// drawn at rest, so the flash is Highlight on and off.
function element_flash_colour(flags) {
    if (flags & 1)
        return "flash";
    if ((flags & 2) && !board_forced_colours())
        return "flash-alternate";
    return null;
}

function board_media_query(query) {
    return window.matchMedia ? window.matchMedia(query) : null;
}
var board_dark_query = board_media_query("(prefers-color-scheme: dark)");
var board_contrast_query = board_media_query("(prefers-contrast: more)");
var board_forced_query = board_media_query("(forced-colors: active)");
var board_reduced_motion_query =
    board_media_query("(prefers-reduced-motion: reduce)");

// Whether the browser asks for reduced motion: then a move jumps to
// where it ends instead of animating (post_move() in emcc.c), in every
// puzzle, whatever its board style. A completion flash still runs.
function board_reduce_motion() {
    return board_query_matches(board_reduced_motion_query);
}

function board_query_matches(query) {
    return query !== null && query.matches;
}

function board_setting_load(key) {
    try {
        return localStorage.getItem(key);
    } catch (error) {
        // Storage is unavailable, so use the default.
        return null;
    }
}

function board_setting_save(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch (error) {
        // Storage is unavailable: the choice lasts for this page only.
    }
}

// The colours a player can replace with Custom Colours, in the order
// the Colours dialog shows them, with the dialog's names for them.
// A puzzle's dialog shows only those its colour table has.
var custom_colour_names = ["background", "board", "spaces", "odd-tiles",
                           "even-tiles", "tile-numbers", "arrows", "pivots",
                           "orientation-marks", "cursor"];
var custom_colour_labels = {
    "background": "Background", "board": "Board", "spaces": "Spaces",
    "odd-tiles": "Odd tiles", "even-tiles": "Even tiles",
    "tile-numbers": "Tile numbers", "arrows": "Arrows", "pivots": "Pivots",
    "orientation-marks": "Orientation marks", "cursor": "Cursor"
};
// Names stored by earlier versions, and the colours each now stands
// for where those have no colour of their own: one Tiles colour was
// split into Odd tiles and Even tiles.
var custom_colour_aliases = { "tiles": ["odd-tiles", "even-tiles"] };

// Custom Colours belong to one puzzle, so they're stored by page, as
// the preferences are, as JSON: {"light":{"odd-tiles":"#6a1b9a"},...}.
function custom_colours_key() {
    return location.pathname + " colours";
}

// Custom Colours from their stored JSON, as { light, dark }. Anything
// that isn't JSON is ignored entirely, and so is any entry with an
// unknown name or a value that isn't #rrggbb. An earlier name in
// custom_colour_aliases fills in the colours it stands for.
function custom_colours_parse(text) {
    var custom = { light: {}, dark: {} };
    var data = null;
    try {
        data = JSON.parse(text);
    } catch (error) {
        return custom;
    }
    if (data === null || typeof data !== "object")
        return custom;
    ["light", "dark"].forEach(function(appearance) {
        var set = data[appearance];
        if (set === null || typeof set !== "object")
            return;
        var valid = function(value) {
            return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
        };
        custom_colour_names.forEach(function(name) {
            if (valid(set[name]))
                custom[appearance][name] = set[name].toLowerCase();
        });
        Object.keys(custom_colour_aliases).forEach(function(alias) {
            if (!valid(set[alias]))
                return;
            custom_colour_aliases[alias].forEach(function(name) {
                if (!custom[appearance][name])
                    custom[appearance][name] = set[alias].toLowerCase();
            });
        });
    });
    return custom;
}

// Whether two sets of Custom Colours are the same.
function custom_colours_equal(a, b) {
    return ["light", "dark"].every(function(appearance) {
        return custom_colour_names.every(function(name) {
            return a[appearance][name] === b[appearance][name];
        });
    });
}

// Store this puzzle's Custom Colours, leaving out an appearance with
// none, and removing the key altogether if there are none at all.
function custom_colours_save() {
    var data = {}, any = false;
    ["light", "dark"].forEach(function(appearance) {
        if (Object.keys(board_style.custom[appearance]).length > 0) {
            data[appearance] = board_style.custom[appearance];
            any = true;
        }
    });
    try {
        if (any)
            localStorage.setItem(custom_colours_key(), JSON.stringify(data));
        else
            localStorage.removeItem(custom_colours_key());
    } catch (error) {
        // Storage is unavailable: the colours last for this page only.
    }
}

// Read the board style, appearance and Colour Preset, falling back to
// Modern, System and Standard if they're missing, unknown or storage is
// unavailable, and this puzzle's Custom Colours.
function board_style_load() {
    var style = board_setting_load(board_style_key);
    board_style.style = (style === "classic" ? "classic" : "modern");
    var appearance = board_setting_load(board_appearance_key);
    board_style.appearance = (appearance === "light" ||
                              appearance === "dark" ? appearance : "system");
    var preset = board_setting_load(board_colour_preset_key);
    board_style.preset = (board_colour_presets.indexOf(preset) >= 0 ?
                          preset : "standard");
    board_style.custom = custom_colours_parse(
        board_setting_load(custom_colours_key()));
}

// The board's appearance, "light" or "dark": the one the player chose,
// or under System the browser's colour scheme.
function board_appearance() {
    if (board_style.appearance !== "system")
        return board_style.appearance;
    return board_query_matches(board_dark_query) ? "dark" : "light";
}

function board_contrast() {
    return board_query_matches(board_contrast_query) ? "more" : "normal";
}

function board_forced_colours() {
    return board_query_matches(board_forced_query);
}

// A hidden element, never given a colour scheme, whose computed style
// tells us what a CSS system colour currently is.
var board_colour_probe = null;

// A colour as [r, g, b, a], from what getComputedStyle gives for one:
// "rgb(r, g, b)", "rgba(r, g, b, a)" or "#rrggbb".
function board_colour_parse(colour) {
    var m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(colour);
    if (m)
        return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16), 1];
    var parts = (colour.match(/[0-9.]+/g) || []).map(Number);
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0,
            parts.length > 3 ? parts[3] : 1];
}

function board_colour_hex(rgb) {
    var hex = "#";
    for (var i = 0; i < 3; i++)
        hex += ("0" + Math.round(rgb[i]).toString(16)).slice(-2);
    return hex;
}

// The CSS system colour `name` as [r, g, b, a].
function board_system_colour_rgba(name) {
    if (board_colour_probe === null) {
        board_colour_probe = document.createElement("span");
        board_colour_probe.style.display = "none";
        board_colour_probe.style.setProperty("forced-color-adjust", "none");
        document.body.appendChild(board_colour_probe);
    }
    board_colour_probe.style.color = "";
    board_colour_probe.style.color = name;
    return board_colour_parse(getComputedStyle(board_colour_probe).color);
}

// The CSS system colour `name` as #rrggbb, drawn over the colour
// `under` (#rrggbb) if it isn't opaque.
function board_system_colour(name, under) {
    var top = board_system_colour_rgba(name);
    var bottom = board_colour_parse(under || "#ffffff");
    var a = top[3];
    return board_colour_hex([0, 1, 2].map(function(i) {
        return top[i] * a + bottom[i] * (1 - a);
    }));
}

// The puzzle's default colour table, or null if it has none.
function element_colour_table() {
    if (board_elements.puzzle === null)
        return null;
    return element_colour_defaults[board_elements.puzzle.name] || null;
}

// Whether the page draws this puzzle's board elements.
function board_style_modern() {
    return board_style.style === "modern" && element_colour_table() !== null;
}

// The current colour for one element colour name, as #rrggbb, or
// null: the player's Custom Colour for the board's appearance if
// there is one, which wins over every default, or else the default.
// Under forced colours, a system colour that isn't opaque is taken
// over `under` (#rrggbb) if given, or else over its usual colour.
function element_colour(name, under) {
    var table = element_colour_table();
    if (table === null || !table.standard.light.normal[name])
        return null;
    var custom = board_style.custom[board_appearance()][name];
    if (custom)
        return custom;
    if (board_forced_colours() && element_system_colours[name]) {
        var system = element_system_colours[name];
        return board_system_colour(system.system, under ? under :
                                   system.over ? element_colour(system.over) :
                                   null);
    }
    return table[board_style.preset][board_appearance()][board_contrast()][name];
}

// Black or white, whichever contrasts more with `colour` (#rrggbb), by
// WCAG 2 relative luminance, as the Mac picks its Increase Contrast
// hairlines.
function board_hairline_colour(colour) {
    var rgb = board_colour_parse(colour);
    var linear = rgb.slice(0, 3).map(function(c) {
        c /= 255;
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    var l = 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    var with_black = (l + 0.05) / 0.05, with_white = 1.05 / (l + 0.05);
    return with_black >= with_white ? "#000000" : "#ffffff";
}

// The 1-pixel edge an element of `kind` gets, drawn in `body`, or null
// for none. At rest there's none, as on the Mac. Under forced colours,
// Tiles get ButtonBorder. Under prefers-contrast: more, Tiles and the
// Board get a black or white hairline against the colour around them.
// A flashing Tile is surrounded by Spaces flashing with it, so its
// hairline is against its own colour.
function board_element_edge(kind, body, flashing) {
    if (board_forced_colours())
        return kind === "tile" ? board_system_colour("ButtonBorder", body) : null;
    if (board_contrast() !== "more")
        return null;
    if (kind === "tile")
        return board_hairline_colour(flashing ? body :
                                     element_colour("spaces"));
    if (kind === "board")
        return board_hairline_colour(element_colour("background"));
    return null;
}

// The width of a Tile's border, for a Tile w by h: a thirtieth of its
// shorter side, and at least 1, so it grows
// with the Tile when the board is zoomed. If that leaves no body, the
// Tile has no border.
function board_tile_border(w, h) {
    var border = Math.max(1, Math.floor(Math.min(w, h) / 30));
    return Math.min(w, h) > 2 * border ? border : 0;
}

// Called for every board element the puzzle draws. Returns whether we
// drew it. Where the Board and the Tiles are is kept whatever the
// style, for drawing Arrows and Pivots, which are placed against them.
function board_element_draw(kind, flags, id, label, x, y, w, h, label_y) {
    board_style.converted = true;
    var name = element_kinds[kind];
    if (name === "board") {
        board_style.board_rect = { x: x, y: y, w: w, h: h };
        board_style.tile_rects = {};
    } else if (name === "tile") {
        board_style.tile_rects[id] = { x: x, y: y, w: w, h: h };
    }
    if (!board_style_modern())
        return false;
    switch (name) {
      case "tile":
        return board_draw_tile(flags, id, label, x, y, w, h, label_y);
      case "arrow":
        return board_draw_arrow(flags, x, y, w, h);
      case "pivot":
        return board_draw_pivot(flags, x, y, w, h);
    }
    var body = element_colour(element_body_colour(name, id));
    if (body === null)
        return false;
    var flash = element_flash_colour(flags);
    if (flash !== null)
        body = element_colour(flash);
    ctx.fillStyle = body;
    ctx.fillRect(x, y, w, h);
    var edge = board_element_edge(name, body, flash !== null);
    if (edge !== null && w > 2 && h > 2) {
        ctx.strokeStyle = edge;
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    }
    board_draw_cursor(flags, x, y, w, h);
    return true;
}

// Called for each frame of a rotating element: a Tile, drawn as at
// rest, turned angle radians anticlockwise on screen about (cx, cy).
// Returns whether we drew it: never under Classic, nor any other kind.
function board_element_draw_rotated(kind, flags, id, label, x, y, w, h,
                                    label_y, cx, cy, angle) {
    if (!board_style_modern() || element_kinds[kind] !== "tile")
        return false;
    ctx.save();
    // The canvas's y runs down, so a positive rotation is clockwise.
    ctx.translate(cx, cy);
    ctx.rotate(-angle);
    ctx.translate(-cx, -cy);
    var drawn = board_draw_tile(flags, id, label, x, y, w, h, label_y);
    ctx.restore();
    return drawn;
}

// A Tile: its border in the Spaces colour, so Tiles of one colour
// don't run into each other, its body, any hairline, its orientation
// mark, its focus ring, and its label. In a flash the Spaces flash
// with the Tile, so the border does too.
function board_draw_tile(flags, id, label, x, y, w, h, label_y) {
    var body = element_colour(element_body_colour("tile", id));
    if (body === null)
        return false;
    var rest = body;
    var flash = element_flash_colour(flags);
    if (flash !== null)
        body = element_colour(flash);
    var border = board_tile_border(w, h);
    ctx.fillStyle = flash !== null ? body : element_colour("spaces");
    ctx.fillRect(x, y, w, h);
    var bx = x + border, by = y + border, bw = w - 2 * border, bh = h - 2 * border;
    ctx.fillStyle = body;
    ctx.fillRect(bx, by, bw, bh);
    var edge = board_element_edge("tile", body, flash !== null);
    if (edge !== null && bw > 2 && bh > 2) {
        ctx.strokeStyle = edge;
        ctx.lineWidth = 1;
        ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
    }
    var orientation = element_orientation(flags);
    var mark = orientation !== null ? element_colour("orientation-marks", body) :
        null;
    if (mark !== null) {
        ctx.fillStyle = mark;
        board_orientation_mark_path(orientation, bx, by, bw, bh);
        ctx.fill();
    }
    board_draw_cursor(flags, bx, by, bw, bh);
    if (label !== null) {
        // As draw_text() would with FONT_VARIABLE, a third of the
        // height, and ALIGN_VCENTRE | ALIGN_HCENTRE.
        canvas_set_font(ctx, (h / 3) | 0, false);
        // In a flash the Label keeps its colour, except on Highlight.
        ctx.fillStyle = (flash !== null && board_forced_colours()) ?
            board_system_colour("HighlightText", body) :
            element_colour(element_label_colour, rest);
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(label, x + ((w / 2) | 0), label_y);
    }
    return true;
}

// How wide a focus ring is, in the puzzle's drawing coordinates: 2 CSS
// pixels at 100% Board Zoom, growing and shrinking with it, but never
// under 1 CSS pixel.
function board_focus_ring_width() {
    var zoom = board_zoom_scale() || board_zoom.fitted || 1;
    var dpr = window.devicePixelRatio || 1;
    return Math.max(1, 2 * zoom) * dpr / fe_scale;
}

// The focus ring of an element under the keyboard cursor
// (ELEMENT_CURSOR), along the inside of its rectangle, in the Cursor
// colour. Nothing if the flags don't have it or there's no colour.
function board_draw_cursor(flags, x, y, w, h) {
    if (!(flags & 4))
        return;
    var colour = element_colour("cursor");
    var width = Math.min(board_focus_ring_width(), Math.min(w, h) / 2);
    if (colour === null || width <= 0)
        return;
    ctx.save();
    ctx.strokeStyle = colour;
    ctx.lineWidth = width;
    ctx.strokeRect(x + width / 2, y + width / 2, w - width, h - width);
    ctx.restore();
}

// Which way an Arrow at this rectangle points: away from the Board,
// the way it shifts its row or column.
function board_arrow_direction(x, y, w, h) {
    var board = board_style.board_rect;
    if (!board)
        return "up";
    if (x + w <= board.x) return "left";
    if (x >= board.x + board.w) return "right";
    if (y + h <= board.y) return "up";
    return "down";
}

// Upstream's 7-point arrow (sixteen.c's draw_arrow) in a rectangle, as a
// path, in fractions of its side: the tip three-quarters of the way
// out, the head across the middle half, the shaft a quarter wide.
function board_arrow_path(direction, x, y, w, h) {
    // [along, across], along running from the Board's side outwards.
    var shape = [[0.75, 0.5], [0.5, 0.75], [0.5, 0.625], [0.25, 0.625],
                 [0.25, 0.375], [0.5, 0.375], [0.5, 0.25]];
    ctx.beginPath();
    shape.forEach(function(p, i) {
        var along = p[0], across = p[1], px, py;
        switch (direction) {
          case "up": px = x + across * w; py = y + h - along * h; break;
          case "down": px = x + across * w; py = y + along * h; break;
          case "left": px = x + w - along * w; py = y + across * h; break;
          default: px = x + along * w; py = y + across * h; break;
        }
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.closePath();
}

// An Arrow: the Background over its rectangle, then Upstream's arrow
// shape in the Arrows colour, pointing away from the Board, with round
// joins, and its focus ring. Declined without an Arrows colour.
function board_draw_arrow(flags, x, y, w, h) {
    var fill = element_colour("arrows");
    if (fill === null)
        return false;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.fillStyle = element_colour("background");
    ctx.fillRect(x, y, w, h);
    board_arrow_path(board_arrow_direction(x, y, w, h), x, y, w, h);
    ctx.fillStyle = fill;
    ctx.strokeStyle = fill;
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(1, Math.min(w, h) / 24);
    ctx.fill();
    ctx.stroke();
    board_draw_cursor(flags, x, y, w, h);
    ctx.restore();
    return true;
}

// Whether a Pivot at this rectangle is an odd block's: its centre lies
// inside a single Tile, away from its edges, rather than where Tiles
// meet.
function board_odd_block_pivot(x, y, w, h) {
    var cx = x + w / 2, cy = y + h / 2, rects = board_style.tile_rects;
    return Object.keys(rects).some(function(id) {
        var t = rects[id];
        return cx >= t.x + t.w / 4 && cx < t.x + t.w * 3 / 4 &&
            cy >= t.y + t.h / 4 && cy < t.y + t.h * 3 / 4;
    });
}

// A Pivot's dot: a fifth of a Tile across, and at least 1.
function board_pivot_dot_diameter() {
    var rects = board_style.tile_rects, ids = Object.keys(rects);
    var tile = ids.length > 0 ? Math.min(rects[ids[0]].w, rects[ids[0]].h) : 0;
    return Math.max(1, tile / 5);
}

// A Pivot, an overlay: a filled dot in the Pivots colour at its centre,
// and a ring round it for the keyboard cursor, both inside its
// rectangle. The rest of the rectangle is left as the Tiles left it. An
// odd block's Pivot draws nothing. Declined without a Pivots colour.
function board_draw_pivot(flags, x, y, w, h) {
    var fill = element_colour("pivots");
    if (fill === null)
        return false;
    if (board_odd_block_pivot(x, y, w, h))
        return true;
    var cx = x + w / 2, cy = y + h / 2, side = Math.min(w, h);
    var diameter = Math.min(board_pivot_dot_diameter(), side);
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(cx, cy, diameter / 2, 0, 2 * Math.PI);
    ctx.fill();
    var cursor = (flags & 4) ? element_colour("cursor") : null;
    if (cursor !== null) {
        // Between the dot and the rectangle's edge, hugging the edge.
        var room = (side - diameter) / 2;
        var width = Math.min(board_focus_ring_width(), Math.max(1, room * 0.6));
        ctx.strokeStyle = cursor;
        ctx.lineWidth = width;
        ctx.beginPath();
        ctx.arc(cx, cy, side / 2 - width / 2, 0, 2 * Math.PI);
        ctx.stroke();
    }
    ctx.restore();
    return true;
}

// An oriented Tile's mark, as a path: a triangle a fifth of the Tile
// wide and a ninth deep, its tip an eighth of the Tile in from the edge
// it points to, clear of the label in the middle.
function board_orientation_mark_path(direction, x, y, w, h) {
    var side = Math.min(w, h);
    var half = side / 10, depth = side / 9, gap = side / 8;
    var cx = x + w / 2, cy = y + h / 2, points;
    switch (direction) {
      case "up":
        points = [[cx, y + gap], [cx + half, y + gap + depth],
                  [cx - half, y + gap + depth]];
        break;
      case "down":
        points = [[cx, y + h - gap], [cx - half, y + h - gap - depth],
                  [cx + half, y + h - gap - depth]];
        break;
      case "left":
        points = [[x + gap, cy], [x + gap + depth, cy - half],
                  [x + gap + depth, cy + half]];
        break;
      default:
        points = [[x + w - gap, cy], [x + w - gap - depth, cy + half],
                  [x + w - gap - depth, cy - half]];
        break;
    }
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    ctx.lineTo(points[1][0], points[1][1]);
    ctx.lineTo(points[2][0], points[2][1]);
    ctx.closePath();
}

// Called for every rectangle drawn in colour 0, with that colour.
// Under Modern, a fill of the whole canvas (the mid end's first fill
// of a new drawing) is the background around the board, so it's drawn
// in our background colour instead.
function board_style_surround(x, y, w, h, fill) {
    if (x > 0 || y > 0 || (x + w) * fe_scale < offscreen_canvas.width ||
        (y + h) * fe_scale < offscreen_canvas.height)
        return fill;
    if (board_style.converted && board_style_modern()) {
        board_style.surround_stale = false;
        return element_colour("background");
    }
    board_style.surround_stale = true;
    return fill;
}

// Called after every redraw. If the canvas was filled before we knew
// the puzzle was converted, its background is in the wrong colour, so
// redraw once more.
function board_style_end_draw() {
    if (board_style.converted && board_style_modern() &&
        board_style.surround_stale)
        board_restyle();
}

// The Mac's dark Background default, by contrast: the page's
// background under Dark when the board doesn't give one.
var page_dark_background = { normal: "#1c1c1e", more: "#0f0f10" };

// The page's background around the canvas follows the board's, and
// the page follows the board's appearance: under Dark, its own rules
// in jspage.pl restyle it, on the board's Background under Modern.
// Under Light it's left exactly as it was. Yellow on Black is a dark
// scheme in either appearance, so a board drawn in it gets the Dark
// page too, except under forced colours, which win over the preset.
function board_style_page_background() {
    var root = document.documentElement;
    var background = null;
    var drawn = board_style.converted && board_style_modern();
    if (drawn)
        background = element_colour("background");
    if (colours.length > 0 || background !== null)
        root.style.setProperty("--puzzle-background",
                               background || colours[0]);
    if (board_appearance() === "dark" ||
        (drawn && board_style.preset === "yellow-on-black" &&
         !board_forced_colours())) {
        root.setAttribute("data-appearance", "dark");
        root.style.setProperty("--page-background", background ||
                               page_dark_background[board_contrast()]);
    } else {
        root.removeAttribute("data-appearance");
        root.style.removeProperty("--page-background");
        if (root.getAttribute("style") === "")
            root.removeAttribute("style");
    }
}

// Redraw the whole board in its current style. It's run once the
// current call into C has returned, so it's safe to ask for from
// inside a redraw, and several requests make one redraw.
function board_restyle() {
    if (board_style.restyle_queued)
        return;
    board_style.restyle_queued = true;
    Promise.resolve().then(function() {
        board_style.restyle_queued = false;
        board_style_page_background();
        command(11);
    });
}

// The default for one Custom Colour under `appearance`, as #rrggbb,
// as the Colours dialog shows it: the Colour Preset's. Under forced
// colours it's the system colour, whatever its alpha. A puzzle without
// its own table shows Fifteen's, the Modern defaults it will start from.
function custom_colour_default(name, appearance) {
    if (board_forced_colours() && element_system_colours[name])
        return board_colour_hex(
            board_system_colour_rgba(element_system_colours[name].system));
    var table = element_colour_table() || element_colour_defaults["Fifteen"];
    return table[board_style.preset][appearance][board_contrast()][name];
}

// Game > Colours...: the player's Custom Colours for this puzzle, for
// Light and Dark. Changes show on the board as they're made, when
// they're for the board's appearance; OK stores them, and Cancel puts
// back the ones the dialog opened with.
function colours_dialog() {
    var opened = JSON.parse(JSON.stringify(board_style.custom));
    var classic = board_style.style === "classic";
    var chosen = board_appearance();
    var name = board_elements.puzzle ? board_elements.puzzle.name : "Puzzle";
    var rows = [];

    // A restyle, if the change is to what the board shows.
    var preview = function(appearance) {
        if (appearance === board_appearance())
            board_restyle();
    };
    var refresh = function() {
        rows.forEach(function(row) {
            var custom = board_style.custom[chosen][row.name];
            row.well.value = custom || custom_colour_default(row.name, chosen);
            row.well.disabled = classic;
            row.reset.disabled = classic || !custom;
        });
    };

    dialog_init(name + " colours");

    if (classic) {
        var note = document.createElement("p");
        note.textContent = "Custom Colours apply to the Modern Board Style.";
        dlg_form.appendChild(note);
    }

    var fieldset = document.createElement("fieldset");
    fieldset.className = "coloursappearance";
    var legend = document.createElement("legend");
    legend.textContent = "Appearance";
    fieldset.appendChild(legend);
    ["light", "dark"].forEach(function(appearance) {
        var label = document.createElement("label");
        var radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "coloursappearance";
        radio.value = appearance;
        radio.checked = (appearance === chosen);
        radio.onchange = function() {
            chosen = appearance;
            refresh();
        };
        label.appendChild(radio);
        label.appendChild(document.createTextNode(
            appearance === "light" ? " Light" : " Dark"));
        fieldset.appendChild(label);
    });
    dlg_form.appendChild(fieldset);

    var table = element_colour_table() || element_colour_defaults["Fifteen"];
    custom_colour_names.filter(function(colour) {
        return table.standard.light.normal[colour] !== undefined;
    }).forEach(function(colour) {
        var row = { name: colour };
        var div = document.createElement("div");
        div.className = "colourrow";
        var label = document.createElement("label");
        label.htmlFor = "colour-" + colour;
        label.textContent = custom_colour_labels[colour];
        row.well = document.createElement("input");
        row.well.type = "color";
        row.well.id = "colour-" + colour;
        // Only picking a colour makes a Custom Colour.
        row.well.oninput = function() {
            board_style.custom[chosen][colour] = row.well.value.toLowerCase();
            row.reset.disabled = false;
            preview(chosen);
        };
        row.reset = document.createElement("input");
        row.reset.type = "button";
        row.reset.value = "Reset";
        row.reset.setAttribute("aria-label",
                               "Reset " + custom_colour_labels[colour]);
        row.reset.onclick = function() {
            delete board_style.custom[chosen][colour];
            refresh();
            preview(chosen);
        };
        div.appendChild(label);
        div.appendChild(row.well);
        div.appendChild(row.reset);
        dlg_form.appendChild(div);
        rows.push(row);
    });

    var reset_all = document.createElement("input");
    reset_all.type = "button";
    reset_all.value = "Reset all";
    reset_all.disabled = classic;
    reset_all.onclick = function() {
        board_style.custom = { light: {}, dark: {} };
        refresh();
        board_restyle();
    };
    dlg_form.appendChild(reset_all);
    dlg_form.appendChild(document.createElement("br"));

    refresh();
    dialog_launch(function(event) {
        if (!custom_colours_equal(board_style.custom, opened))
            custom_colours_save();
        dialog_cleanup();
    }, function(event) {
        var changed = !custom_colours_equal(board_style.custom, opened);
        board_style.custom = opened;
        dialog_cleanup();
        if (changed)
            board_restyle();
    });
}

// Set up one of the board's radio-group submenus, for board_style's
// `field`, stored under `key`.
function board_setting_menu(name, field, key) {
    var ticks = menuform.querySelectorAll("input[name='" + name + "']");
    for (var i = 0; i < ticks.length; i++) {
        ticks[i].checked = (ticks[i].value === board_style[field]);
        ticks[i].onclick = function(event) {
            if (dlg_dimmer !== null)
                return;
            board_style[field] = event.target.value;
            board_setting_save(key, board_style[field]);
            board_restyle();
            // Close the menu, as choosing a Type does.
            onscreen_canvas.focus();
        };
    }
}

// Set up the Board style, Appearance and Colour preset submenus and
// follow the browser's colour scheme, contrast and forced colours.
// Called at startup, before the first redraw.
function board_style_init() {
    board_style_load();
    board_setting_menu("boardstyle", "style", board_style_key);
    board_setting_menu("appearance", "appearance", board_appearance_key);
    board_setting_menu("colourpreset", "preset", board_colour_preset_key);
    board_style_page_background();
    [board_dark_query, board_contrast_query, board_forced_query].forEach(
        function(query) {
            if (query !== null)
                query.addListener(board_restyle);
        });
    // Turned on, reduced motion ends a move that's animating now.
    if (board_reduced_motion_query !== null)
        board_reduced_motion_query.addListener(function() {
            if (board_reduce_motion() && command)
                command(12);
        });
}

// Board Zoom (Spec 0010): the board's size as a step, a percentage of
// the size the puzzle is drawn at by default, in CSS pixels, or Zoom to
// Fit, the largest size that fits the window below the menu bar.
// Browser zoom multiplies on top. resize() in emcc.c scales the
// puzzle's preferred tile size by it, so only the canvas changes size.
var board_zoom_steps = [25, 50, 75, 100, 150, 200, 300, 400];
var board_zoom = {
    // The current step, in percent, or "fit" for Zoom to Fit.
    step: 100,
    // In Zoom to Fit, the fitted board's size as a scale on its size at
    // 100% (js_board_zoom_fitted).
    fitted: 1,
    // True while something, such as a drag of the resize handle, is
    // sizing the board itself, so that Zoom to Fit doesn't refit.
    holding: false,
    // While the resize handle is being dragged, the board's scale on
    // its size at 100%, which isn't a level; otherwise null.
    drag: null,
    // During a drag, the board's size at 100%, in CSS pixels.
    drag_base: null,
    // The mid end's tile size at the current size, in canvas pixels
    // (js_canvas_set_size).
    tilesize: 0,
    // C's rescale_puzzle(), which sizes the board again.
    rescale: null,
    // What each step would give, from the last probe of the steps
    // (js_board_zoom_probed): its canvas size in device pixels and
    // its tile size in CSS pixels, by step. Empty until the first.
    probed: {},
    // The pixel ratio of the last probe.
    probed_dpr: null,
    // The number of probes so far, for tests.
    probes: 0,
    // True while the next sizing is for something that doesn't change
    // the layout, such as choosing a step, so the last probe still
    // holds.
    reuse_probe: false,
    // True between a probe and js_get_board_zoom.
    just_probed: false,
    // The status bar's text from the mid end, and the message that's
    // shown instead when a canvas couldn't be allocated, or null.
    status: "",
    message: null
};

// The canvas cap: the largest canvas a browser will reliably draw,
// in device pixels on each side and in area.
var board_zoom_cap_side = 16384;
var board_zoom_cap_area = 16777216;

// Board Zoom belongs to one puzzle, so it's stored by page, as Custom
// Colours are.
function board_zoom_key() {
    return location.pathname + " board zoom";
}

// Whether a level is one: a step or "fit".
function board_zoom_valid(level) {
    return level === "fit" || board_zoom_steps.indexOf(level) >= 0;
}

// A level as a radio item's value or the stored value has it.
function board_zoom_parse(value) {
    return value === "fit" ? "fit" : Number(value);
}

// The stored level, or 100% if there's none, it isn't a level, or
// storage is unavailable.
function board_zoom_load() {
    var stored = board_setting_load(board_zoom_key());
    var level = board_zoom_parse(stored);
    board_zoom.step = (stored !== null && board_zoom_valid(level) ?
                       level : 100);
}

// The scale resize() applies to the preferred tile size, or 0 in Zoom
// to Fit, where it fits board_zoom_fit_area().
function board_zoom_scale() {
    if (board_zoom.drag !== null)
        return board_zoom.drag;
    return board_zoom.step === "fit" ? 0 : board_zoom.step / 100;
}

// Zoom to Fit's area, in CSS pixels: the window's width less the
// page's side margins, and its height less the menu bar (with the space
// below it) and the status bar. The headings above the menu bar don't
// count. While the puzzle is still hidden, it's estimated from the
// window, and post_init() fits again once it's shown.
function board_zoom_fit_area() {
    var root = document.documentElement;
    var body = getComputedStyle(document.body);
    var width = root.clientWidth - parseFloat(body.marginLeft) -
        parseFloat(body.marginRight);
    var height = root.clientHeight;
    if (menuform !== null && menuform.offsetParent !== null) {
        var menu = menuform.getBoundingClientRect();
        var canvas = onscreen_canvas.getBoundingClientRect();
        height -= canvas.top - menu.top;
        if (statusbar !== null)
            height -= statusbar.getBoundingClientRect().height;
    }
    return { width: Math.max(width, 1), height: Math.max(height, 1) };
}

// Zoom to Fit's area in device pixels, within the canvas cap, as
// js_canvas_get_preferred_size gives it to the mid end.
function board_zoom_fit_device_area() {
    var area = board_zoom_fit_area();
    var dpr = window.devicePixelRatio || 1;
    var w = Math.min(Math.floor(area.width * dpr), board_zoom_cap_side);
    var h = Math.min(Math.floor(area.height * dpr), board_zoom_cap_side);
    if (w * h > board_zoom_cap_area) {
        var shrink = Math.sqrt(board_zoom_cap_area / (w * h));
        w = Math.floor(w * shrink);
        h = Math.floor(h * shrink);
    }
    return { width: Math.max(w, 1), height: Math.max(h, 1) };
}

// Size the board again for its level, reusing the last probe of the
// steps: for a change that leaves the layout as it was.
function board_zoom_resize() {
    board_zoom.reuse_probe = true;
    try {
        board_zoom.rescale();
    } finally {
        board_zoom.reuse_probe = false;
    }
}

// When the window resizes: in Zoom to Fit, fit the board to it again,
// unless something is holding its size. At a step, the step stays,
// but which steps the tile rule allows may change.
function board_zoom_refit() {
    if (board_zoom.rescale === null)
        return;
    if (board_zoom.step === "fit" && !board_zoom.holding)
        board_zoom_resize();
    board_zoom_menu_update();
}

// After a change of layout that resize() can't see coming, such as
// the puzzle being shown: size the board again with a new probe, so
// that a step that's no longer available changes (Requirement 23).
function board_zoom_relayout() {
    if (board_zoom.rescale === null)
        return;
    board_zoom.rescale();
    board_zoom_menu_update();
}

// Whether resize() must probe the steps again first: always, unless
// the sizing is one that leaves the layout as it was and the pixel
// ratio is the one last probed at.
function board_zoom_probe_wanted() {
    return !board_zoom.reuse_probe ||
        board_zoom.probed_dpr !== (window.devicePixelRatio || 1);
}

// Record what step i would give (js_board_zoom_probed).
function board_zoom_probed(i, w, h, tilesize) {
    var dpr = window.devicePixelRatio || 1;
    if (i === 0) {
        board_zoom.probed = {};
        board_zoom.probed_dpr = dpr;
        board_zoom.probes++;
    }
    board_zoom.probed[board_zoom_steps[i]] =
        { width: w, height: h, tile: tilesize / dpr };
    board_zoom.just_probed = true;
}

// Whether a step is available: its canvas is within the canvas cap
// (Requirement 22), and one tile fits in Zoom to Fit's area
// (Requirement 25). A step not yet probed is available.
function board_zoom_available(step) {
    var probe = board_zoom.probed[step];
    if (probe === undefined)
        return true;
    if (probe.width > board_zoom_cap_side ||
        probe.height > board_zoom_cap_side ||
        probe.width * probe.height > board_zoom_cap_area)
        return false;
    var area = board_zoom_fit_area();
    return probe.tile <= area.width && probe.tile <= area.height;
}

// After a probe: a step that's no longer available changes to the
// largest one that is, without asking, and that's stored instead
// (Requirement 23). If no step is available, that's Zoom to Fit.
function board_zoom_drop() {
    if (board_zoom.step === "fit" || board_zoom_available(board_zoom.step))
        return;
    var level = "fit";
    board_zoom_steps.forEach(function(step) {
        if (board_zoom_available(step))
            level = step;
    });
    board_zoom.step = level;
    board_setting_save(board_zoom_key(), String(level));
}

// The scale js_get_board_zoom gives resize(), after dropping a step
// that a probe has just found unavailable.
function board_zoom_sizing_scale() {
    if (board_zoom.just_probed) {
        board_zoom.just_probed = false;
        board_zoom_drop();
    }
    return board_zoom_scale();
}

// Whether the canvas, just sized, was allocated (Technical Decision
// 8). Browsers don't throw when they can't: the 2D context is null, or
// a pixel written at the far corner doesn't read back. A test can force
// a failure with window.boardZoomTestFailAllocation, which nothing
// else reads.
function board_zoom_allocated() {
    if (window.boardZoomTestFailAllocation === true)
        return false;
    var w = onscreen_canvas.width, h = onscreen_canvas.height;
    if (w <= 0 || h <= 0)
        return true;
    var check = onscreen_canvas.getContext('2d', { alpha: false });
    if (check === null || ctx === null)
        return false;
    try {
        var pixel = ctx.createImageData(1, 1);
        pixel.data.set([1, 2, 3, 255]);
        ctx.putImageData(pixel, w - 1, h - 1);
        var back = ctx.getImageData(w - 1, h - 1, 1, 1).data;
        // The new canvas is blank, and the board's first draw after
        // sizing covers it, but put the corner back as it was anyway.
        pixel.data.set([0, 0, 0, 255]);
        ctx.putImageData(pixel, w - 1, h - 1);
        return back[0] === 1 && back[1] === 2 && back[2] === 3;
    } catch (e) {
        return false;
    }
}

// The canvas couldn't be allocated at the current step: switch to
// Zoom to Fit, and say so in the status bar (Requirement 24). The
// board is then sized again.
function board_zoom_allocation_failed() {
    var step = board_zoom.drag !== null ? Math.round(board_zoom.drag * 100) :
        board_zoom.step;
    board_zoom.drag = null;
    board_zoom.step = "fit";
    board_setting_save(board_zoom_key(), "fit");
    board_zoom_show_message(
        "This board is too large to show at " + step + "%.");
}

// The status bar shows the mid end's text, or Board Zoom's message
// while there is one.
function board_zoom_status(text) {
    board_zoom.status = text;
    if (statusbar !== null && board_zoom.message === null)
        statusbar.textContent = text;
}

function board_zoom_show_message(message) {
    board_zoom.message = message;
    if (statusbar !== null)
        statusbar.textContent = message;
}

// Clear Board Zoom's message, on the next Board Zoom change or new
// game.
function board_zoom_clear_message() {
    if (board_zoom.message === null)
        return;
    board_zoom.message = null;
    if (statusbar !== null)
        statusbar.textContent = board_zoom.status;
}

// The tile size in CSS pixels, as the tile rule compares it.
function board_zoom_css_tilesize() {
    return board_zoom.tilesize * fe_scale / (window.devicePixelRatio || 1);
}

// The point at the centre of the part of the board in the window, as
// where it is in the window and as a fraction of the board's size, or
// null if no part of the board is in the window.
function board_zoom_anchor() {
    var r = onscreen_canvas.getBoundingClientRect();
    var root = document.documentElement;
    var left = Math.max(r.left, 0), right = Math.min(r.right, root.clientWidth);
    var top = Math.max(r.top, 0), bottom = Math.min(r.bottom, root.clientHeight);
    if (right <= left || bottom <= top || r.width <= 0 || r.height <= 0)
        return null;
    var x = (left + right) / 2, y = (top + bottom) / 2;
    return { x: x, y: y, fx: (x - r.left) / r.width, fy: (y - r.top) / r.height };
}

// Scroll the page so that the anchor's board point is back where it
// was in the window, as far as the scroll range allows.
function board_zoom_keep(anchor) {
    if (anchor === null)
        return;
    var r = onscreen_canvas.getBoundingClientRect();
    window.scrollBy(r.left + anchor.fx * r.width - anchor.x,
                    r.top + anchor.fy * r.height - anchor.y);
}

// Show the current level in the View menu: its tick, the steps that
// aren't available greyed out, and Zoom In and Zoom Out greyed out
// when there's no step to go to. Zoom to Fit is never greyed out.
function board_zoom_menu_update() {
    var ticks = menuform.querySelectorAll("input[name='boardzoom']");
    for (var i = 0; i < ticks.length; i++) {
        var level = board_zoom_parse(ticks[i].value);
        // While the handle is dragged, the size isn't a level.
        ticks[i].checked = board_zoom.drag === null &&
            level === board_zoom.step;
        ticks[i].disabled = level !== "fit" && !board_zoom_available(level);
        // Its label is greyed out with it.
        ticks[i].parentNode.classList.toggle("disabled", ticks[i].disabled);
    }
    if (zoomin_button)
        zoomin_button.disabled = board_zoom_next(1) === null;
    if (zoomout_button)
        zoomout_button.disabled = board_zoom_next(-1) === null;
}

// Choose a level: store it, size the board for it at once, and return
// focus to the canvas. A step keeps the point at the centre of the
// visible board in place; Zoom to Fit scrolls the menu bar to the top
// of the window.
function board_zoom_choose(level) {
    if (!board_zoom_valid(level))
        return;
    var anchor = board_zoom_anchor();
    onscreen_canvas.focus({ preventScroll: true });
    board_zoom_clear_message();
    board_zoom.step = level;
    board_setting_save(board_zoom_key(), String(level));
    board_zoom_resize();
    if (level === "fit")
        window.scrollTo(0, menuform.getBoundingClientRect().top +
                        window.scrollY);
    else
        board_zoom_keep(anchor);
    board_zoom_menu_update();
}

// The step Zoom In (direction 1) or Zoom Out (-1) goes to, or null if
// there's none: the nearest available step strictly above or below the
// current one, or from Zoom to Fit the fitted size.
function board_zoom_next(direction) {
    var from = board_zoom.step === "fit" ? board_zoom.fitted :
        board_zoom.step / 100;
    var found = null;
    board_zoom_steps.forEach(function(step) {
        if (direction * (step / 100 - from) > 0 &&
            board_zoom_available(step) &&
            (found === null || direction * (step - found) < 0))
            found = step;
    });
    return found;
}

// The step nearest a scale by ratio, among the available steps, as a
// pinch snaps on the Mac, or null if none is available.
function board_zoom_nearest(scale) {
    var found = null, best = Infinity;
    board_zoom_steps.forEach(function(step) {
        var d = Math.abs(Math.log(step / 100 / scale));
        if (board_zoom_available(step) && d < best) {
            found = step;
            best = d;
        }
    });
    return found;
}

// Whether the canvas as sized now is within the canvas cap.
function board_zoom_within_cap() {
    var w = onscreen_canvas.width, h = onscreen_canvas.height;
    return w <= board_zoom_cap_side && h <= board_zoom_cap_side &&
        w * h <= board_zoom_cap_area;
}

// Start a drag of the resize handle: the board's size is now the
// drag's, which no radio item ticks, and Zoom to Fit doesn't refit.
// Returns the board's current scale on its size at 100%, in CSS
// pixels per CSS pixel at 100%.
function board_zoom_drag_start() {
    board_zoom_clear_message();
    var probe = board_zoom.probed[100];
    var dpr = window.devicePixelRatio || 1;
    var base = probe !== undefined ?
        { width: probe.width / dpr, height: probe.height / dpr } : null;
    var scale = board_zoom.step === "fit" ? board_zoom.fitted :
        board_zoom.step / 100;
    if (base === null)
        base = { width: onscreen_canvas.width / dpr / scale,
                 height: onscreen_canvas.height / dpr / scale };
    board_zoom.drag = scale;
    board_zoom.drag_base = base;
    board_zoom.holding = true;
    board_zoom_menu_update();
}

// Size the board for a drag that wants it w by h CSS pixels: the
// largest scale that fits them, from 25% up to the canvas cap, drawn
// by the mid end at that scale (Technical Decision 3).
function board_zoom_drag_to(w, h) {
    if (board_zoom.drag === null)
        return;
    var base = board_zoom.drag_base;
    var scale = Math.min(w / base.width, h / base.height);
    // The canvas cap, estimated from the board's size at 100%. Its
    // borders keep it from growing quite in proportion, so the canvas
    // is checked once sized and shrunk until it's within the cap.
    var dpr = window.devicePixelRatio || 1;
    var bw = base.width * dpr, bh = base.height * dpr;
    var cap = Math.min(board_zoom_cap_side / bw, board_zoom_cap_side / bh,
                       Math.sqrt(board_zoom_cap_area / (bw * bh)));
    scale = Math.max(Math.min(scale, cap), 0.25);
    if (!isFinite(scale) || Math.abs(scale - board_zoom.drag) < 1e-4)
        return;
    board_zoom.drag = scale;
    board_zoom_resize();
    for (var i = 0; i < 8 && board_zoom.drag !== null &&
         board_zoom.drag > 0.25 && !board_zoom_within_cap(); i++) {
        board_zoom.drag = Math.max(board_zoom.drag * 0.98, 0.25);
        board_zoom_resize();
    }
}

// End a drag of the resize handle: snap to the nearest available
// step, which is ticked and stored (Requirement 28).
function board_zoom_drag_end() {
    if (board_zoom.drag === null) {
        board_zoom.holding = false;
        return;
    }
    var step = board_zoom_nearest(board_zoom.drag);
    board_zoom.drag = null;
    board_zoom.holding = false;
    if (step === null)
        step = "fit";
    board_zoom.step = step;
    board_setting_save(board_zoom_key(), String(step));
    board_zoom_resize();
    board_zoom_menu_update();
}

// Right-click on the resize handle: 100% (Actual Size), as a step. If
// the tile rule rules 100% out, the nearest available step instead.
function board_zoom_actual_size() {
    board_zoom_choose(board_zoom_available(100) ? 100 :
                      (board_zoom_nearest(1) || "fit"));
}

// Set up the View menu's Board Zoom items. Called at startup, before
// the board is first sized.
function board_zoom_init() {
    board_zoom.rescale = Module.cwrap('rescale_puzzle', 'void', []);
    board_zoom_load();
    var ticks = menuform.querySelectorAll("input[name='boardzoom']");
    for (var i = 0; i < ticks.length; i++)
        ticks[i].onclick = function(event) {
            if (dlg_dimmer === null)
                board_zoom_choose(board_zoom_parse(event.target.value));
            else
                board_zoom_menu_update();
        };
    [[zoomin_button, 1], [zoomout_button, -1]].forEach(function(pair) {
        if (pair[0]) pair[0].onclick = function(event) {
            var step = board_zoom_next(pair[1]);
            if (dlg_dimmer === null && step !== null)
                board_zoom_choose(step);
        };
    });
    window.addEventListener("resize", board_zoom_refit);
    board_zoom_menu_update();
}

// Set the font on a CanvasRenderingContext2d based on the CSS font
// for the canvas, the requested size, and whether we want something
// monospaced.
function canvas_set_font(ctx, size, monospaced) {
    var s = window.getComputedStyle(onscreen_canvas);
    // First set something that we're certain will work.  Constructing
    // the font string from the computed style is a bit fragile, so
    // this acts as a fallback.
    ctx.font = `${size}px ` + (monospaced ? "monospace" : "sans-serif");
    // In CSS Fonts Module Level 4, "font-stretch" gets serialised as
    // a percentage, which can't be used in
    // CanvasRenderingContext2d.font, so we omit it.
    ctx.font = `${s.fontStyle} ${s.fontWeight} ${size}px ` +
        (monospaced ? "monospace" : s.fontFamily);
}

// Enable and disable items in the CSS menus.
function disable_menu_item(item, disabledFlag) {
    item.disabled = disabledFlag;
}

// Dialog-box functions called from both C and JS.
function dialog_init(titletext) {
    // Forward compatibility: Delete form and dimmer if they already
    // exist.
    dlg_dimmer = document.getElementById("dlgdimmer");
    if (dlg_dimmer) dlg_dimmer.parentElement.removeChild(dlg_dimmer);
    dlg_form = document.getElementById("dlgform");
    if (dlg_form) dlg_form.parentElement.removeChild(dlg_form);

    // Create an overlay on the page which darkens everything
    // beneath it.
    dlg_dimmer = document.createElement("div");
    dlg_dimmer.id = "dlgdimmer";

    // Now create a form which sits on top of that in turn.
    // Named by its title, it's a form landmark for assistive
    // technology.
    dlg_form = document.createElement("form");
    dlg_form.id = "dlgform";
    dlg_form.setAttribute("aria-labelledby", "dlgtitle");

    var title = document.createElement("h2");
    title.id = "dlgtitle";
    title.appendChild(document.createTextNode(titletext));
    dlg_form.appendChild(title);

    dlg_return_funcs = [];
    dlg_ok_function = dlg_cancel_function = null;
}

function dialog_launch(ok_function, cancel_function) {
    // Put in the OK and Cancel buttons at the bottom.
    var button;

    dlg_ok_function = ok_function || null;
    dlg_cancel_function = cancel_function || null;

    if (ok_function) {
        button = document.createElement("input");
        button.type = "button";
        button.value = "OK";
        button.onclick = ok_function;
        dlg_form.appendChild(button);
    }

    if (cancel_function) {
        button = document.createElement("input");
        button.type = "button";
        button.value = "Cancel";
        button.onclick = cancel_function;
        dlg_form.appendChild(button);
    }

    document.body.appendChild(dlg_dimmer);
    document.body.appendChild(dlg_form);
    dlg_form.querySelector("input,select,a").focus();
}

function dialog_cleanup() {
    document.body.removeChild(dlg_dimmer);
    document.body.removeChild(dlg_form);
    dlg_dimmer = dlg_form = null;
    dlg_ok_function = dlg_cancel_function = null;
    onscreen_canvas.focus();
}

function set_capture(element, event) {
    // This is only needed if we don't have Pointer Events available.
    if (element.setCapture !== undefined &&
        element.setPointerCapture === undefined) {
        element.setCapture(true);
        return;
    }
}

// Init function called early in main().
function initPuzzle() {
    // Construct the off-screen canvas used for double buffering.
    onscreen_canvas = document.getElementById("puzzlecanvas");
    offscreen_canvas = document.createElement("canvas");
    ctx = offscreen_canvas.getContext('2d', { alpha: false });

    // Stop right-clicks on the puzzle from popping up a context menu.
    // We need those right-clicks!
    onscreen_canvas.oncontextmenu = function(event) { return false; }

    // Set up mouse handlers. We do a bit of tracking of the currently
    // pressed mouse buttons, to avoid sending mousemoves with no
    // button down (our puzzles don't want those events).
    var mousedown = Module.cwrap('mousedown', 'boolean',
                                 ['number', 'number', 'number']);

    var button_phys2log = [null, null, null];
    var buttons_down = function() {
        var i, toret = 0;
        for (i = 0; i < 3; i++)
            if (button_phys2log[i] !== null)
                toret |= 1 << button_phys2log[i];
        return toret;
    };

    onscreen_canvas.onpointerdown = function(event) {
        // Arrange that all mouse (and pointer) events are sent to
        // this element until all buttons are released.  We can assume
        // that if we managed to receive a pointerdown event,
        // Element.setPointerCapture() is available.
        onscreen_canvas.setPointerCapture(event.pointerId);
    }
    onscreen_canvas.onmousedown = function(event) {
        if (event.button >= 3)
            return;

        var xy = canvas_mouse_coords(event, onscreen_canvas);
        var logbutton = event.button;
        if (event.shiftKey)
            logbutton = 1;   // Shift-click overrides to middle button
        else if (event.ctrlKey)
            logbutton = 2;   // Ctrl-click overrides to right button

        board_announce_begin("move");
        board_elements.press_result = null;
        var used = mousedown(xy.x, xy.y, logbutton);
        board_announce_end(used && !board_press_had_no_effect());
        if (used)
            event.preventDefault();
        button_phys2log[event.button] = logbutton;

        set_capture(onscreen_canvas, event);
    };
    var mousemove = Module.cwrap('mousemove', 'boolean',
                                 ['number', 'number', 'number']);
    onscreen_canvas.onmousemove = function(event) {
        var down = buttons_down();
        if (down) {
            var xy = canvas_mouse_coords(event, onscreen_canvas);
            if (mousemove(xy.x, xy.y, down))
                event.preventDefault();
        }
    };
    var mouseup = Module.cwrap('mouseup', 'boolean',
                               ['number', 'number', 'number']);
    onscreen_canvas.onmouseup = function(event) {
        if (event.button >= 3)
            return;

        if (button_phys2log[event.button] !== null) {
            var xy = canvas_mouse_coords(event, onscreen_canvas);
            if (mouseup(xy.x, xy.y, button_phys2log[event.button]))
                event.preventDefault();
            button_phys2log[event.button] = null;
        }
    };

    // A press on the accessible board is a click at the centre of
    // what was pressed, through the same entry points as the mouse:
    // with the left button, or the right (2) for a Rotations button
    // turning clockwise. If a square's press has no effect, that's
    // announced.
    board_square_press = function(x, y, element, button) {
        button = button || 0;
        board_announce_begin("move", element &&
                             (element.kind === "tile" ||
                              element.kind === "space") ? element : undefined);
        board_elements.press_result = null;
        var used = mousedown(x, y, button);
        var no_effect = board_press_had_no_effect();
        board_announce_end(used && !no_effect, no_effect);
        mouseup(x, y, button);
    };

    // Set up keyboard handlers. We call event.preventDefault()
    // in the keydown handler if it looks like we might have
    // done something with the key.  This means that users
    // of this puzzle collection in other media
    // can indulge their instinct to press ^R for redo, for example,
    // without accidentally reloading the page.
    var key = Module.cwrap('key', 'boolean', ['number', 'string', 'string',
                                              'number', 'number', 'number']);
    onscreen_canvas.onkeydown = function(event) {
        if (board_overlay !== null)
            board_announce_begin(board_key_action(event));
        var used = key(event.keyCode, event.key, event.char, event.location,
                       event.shiftKey ? 1 : 0, event.ctrlKey ? 1 : 0);
        board_announce_end(used);
        if (used)
            event.preventDefault();
    };

    // command() is a C function called to pass back events which
    // don't fall into other categories like mouse and key events.
    // Mostly those are button presses, but there's also one for the
    // game-type dropdown having been changed.
    var puzzle_command = Module.cwrap('command', 'void', ['number']);
    command = function(n) {
        // A new game (New game, a Type, or OK in Custom..., Enter game
        // ID... or Enter random seed...) clears Board Zoom's message.
        if (n === 2 || n === 3 || n === 5)
            board_zoom_clear_message();
        puzzle_command(n);
    };
    board_style_init();
    board_zoom_init();
    // The game commands, announced as the same keys are.
    var game_command = function(n, action) {
        board_announce_begin(action);
        command(n);
        board_announce_end(true);
    };

    // Event handlers for buttons and things, which call command().
    if (specific_button) specific_button.onclick = function(event) {
        // Ensure we don't accidentally process these events when a
        // dialog is actually active, e.g. because the button still
        // has keyboard focus
        if (dlg_dimmer === null)
            command(0);
    };
    if (random_button) random_button.onclick = function(event) {
        if (dlg_dimmer === null)
            command(1);
    };
    if (new_button) new_button.onclick = function(event) {
        if (dlg_dimmer === null)
            game_command(5, "new_game");
    };
    if (restart_button) restart_button.onclick = function(event) {
        if (dlg_dimmer === null)
            game_command(6, "restart");
    };
    if (undo_button) undo_button.onclick = function(event) {
        if (dlg_dimmer === null)
            game_command(7, "undo");
    };
    if (redo_button) redo_button.onclick = function(event) {
        if (dlg_dimmer === null)
            game_command(8, "redo");
    };
    if (solve_button) solve_button.onclick = function(event) {
        if (dlg_dimmer === null)
            game_command(9, "solve");
    };
    if (prefs_button) prefs_button.onclick = function(event) {
        if (dlg_dimmer === null)
            command(10);
    };
    if (colours_button) colours_button.onclick = function(event) {
        if (dlg_dimmer === null)
            colours_dialog();
    };

    // 'number' is used for C pointers
    var get_save_file = Module.cwrap('get_save_file', 'number', []);
    var free_save_file = Module.cwrap('free_save_file', 'void', ['number']);
    var load_game = Module.cwrap('load_game', 'void', []);
    board_save_file = function() {
        var savefile_ptr = get_save_file();
        var savefile_text = UTF8ToString(savefile_ptr);
        free_save_file(savefile_ptr);
        return savefile_text;
    };

    if (save_button) save_button.onclick = function(event) {
        if (dlg_dimmer === null) {
            var savefile_ptr = get_save_file();
            var savefile_text = UTF8ToString(savefile_ptr);
            free_save_file(savefile_ptr);
            dialog_init("Download saved-game file");
            dlg_form.appendChild(document.createTextNode(
                "Click to download the "));
            var a = document.createElement("a");
            a.download = "puzzle.sav";
            a.href = "data:application/octet-stream," +
                encodeURIComponent(savefile_text);
            a.appendChild(document.createTextNode("saved-game file"));
            dlg_form.appendChild(a);
            dlg_form.appendChild(document.createTextNode("."));
            dlg_form.appendChild(document.createElement("br"));
            dialog_launch(function(event) {
                dialog_cleanup();
            });
        }
    };

    if (load_button) load_button.onclick = function(event) {
        if (dlg_dimmer === null) {
            var input = document.createElement("input");
            input.type = "file";
            input.multiple = false;
            input.addEventListener("change", function(event) {
                if (input.files.length == 1) {
                    var file = input.files.item(0);
                    var reader = new FileReader();
                    reader.addEventListener("load", function() {
                        var pos = 0;
                        savefile_read_callback = function(buf, len) {
                            if (pos + len > reader.result.byteLength)
                                return false;
                            writeArrayToMemory(
                                new Int8Array(reader.result, pos, len), buf);
                            pos += len;
                            return true;
                        }
                        board_announce_begin("load");
                        board_zoom_clear_message();
                        load_game();
                        board_announce_end(true);
                        savefile_read_callback = null;
                    });
                    reader.addEventListener("error", function() {
                        alert("An error occured while loading the file");
                    });
                    reader.readAsArrayBuffer(file);
                }
            });
            input.click();
            onscreen_canvas.focus();
        }
    };

    // Find the next or previous item in a menu, or null if there
    // isn't one.  Skip list items that don't have a child (i.e.
    // separators) or whose child is disabled, or is the label of a
    // disabled radio item.
    function isuseful(item) {
        var child = item.querySelector(":scope > :not(:disabled)");
        if (child !== null && child.tagName === "LABEL" &&
            child.querySelector(":scope > input:disabled") !== null)
            return null;
        return child;
    }
    function nextmenuitem(item) {
        do item = item.nextElementSibling;
        while (item !== null && !isuseful(item));
        return item;
    }
    function prevmenuitem(item) {
        do item = item.previousElementSibling;
        while (item !== null && !isuseful(item));
        return item;
    }
    function firstmenuitem(menu) {
        var item = menu && menu.firstElementChild;
        while (item !== null && !isuseful(item))
            item = item.nextElementSibling;
        return item;
    }
    function lastmenuitem(menu) {
        var item = menu && menu.lastElementChild;
        while (item !== null && !isuseful(item))
            item = item.previousElementSibling;
        return item;
    }
    // Keyboard handlers for the menus.
    function menukey(event) {
        var target = event.target;
        var key = event.key;
        var thisitem = target.closest("li");
        var thismenu = thisitem.closest("ul");
        var targetitem = null;
        var parentitem;
        var parentitem_up = null;
        var parentitem_sideways = null;
        var submenu;
        function ishorizontal(menu) {
            // Which direction does this menu go in?
            var cs = window.getComputedStyle(menu);
            return cs.display == "flex" && cs.flexDirection == "row";
        }
        if (dlg_dimmer !== null)
            return;
        if (["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"]
            .includes(key)) {
            var shortcutitem = thismenu.querySelectorAll(
                ":scope > li:not([role='separator']")[(Number(key) + 9) % 10];
            if (shortcutitem) {
                target = shortcutitem.firstElementChild;
                target.focus();
                thisitem = target.closest("li");
                key = "Enter";
            }
        }
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Enter",
              "Escape", "Backspace", "SoftRight", "F10"]
            .includes(key))
            return;
        if (ishorizontal(thismenu)) {
            // Top-level menu bar.
            if (key == "ArrowLeft")
                targetitem = prevmenuitem(thisitem) || lastmenuitem(thismenu);
            else if (key == "ArrowRight")
                targetitem = nextmenuitem(thisitem) || firstmenuitem(thismenu);
            else if (key == "ArrowUp")
                targetitem = lastmenuitem(thisitem.querySelector("ul"));
            else if (key == "ArrowDown" || key == "Enter")
                targetitem = firstmenuitem(thisitem.querySelector("ul"));
        } else {
            // Ordinary vertical menu.
            parentitem = thismenu.closest("li");
            if (parentitem) {
                if (ishorizontal(parentitem.closest("ul")))
                    parentitem_up = parentitem;
                else
                    parentitem_sideways = parentitem;
            }
            if (key == "ArrowUp")
                targetitem = prevmenuitem(thisitem) || parentitem_up ||
                    lastmenuitem(thismenu);
            else if (key == "ArrowDown")
                targetitem = nextmenuitem(thisitem) || parentitem_up ||
                    firstmenuitem(thismenu);
            else if (key == "ArrowRight")
                targetitem = thisitem.querySelector("li") ||
                    (parentitem_up && nextmenuitem(parentitem_up));
            else if (key == "Enter")
                targetitem = thisitem.querySelector("li");
            else if (key == "ArrowLeft")
                targetitem = parentitem_sideways ||
                    (parentitem_up && prevmenuitem(parentitem_up));
            else if (key == "Backspace")
                targetitem = parentitem;
        }
        if (targetitem)
            targetitem.firstElementChild.focus();
        else if (key == "Enter")
            target.click();
        else if (key == "Escape" || key == "SoftRight" ||
                 key == "F10" || key == "Backspace")
            // Leave the menu entirely.
            onscreen_canvas.focus();
        // Prevent default even if we didn't do anything, as long as this
        // was an interesting key.
        event.preventDefault();
        event.stopPropagation();
    }
    menuform.addEventListener("keydown", menukey);

    // Open documentation links within the application in KaiOS.
    for (var elem of document.querySelectorAll("#gamemenu a[href]")) {
        elem.addEventListener("click", function(event) {
            window.open(event.target.href);
            event.preventDefault();
        });
    }

    // In IE, the canvas doesn't automatically gain focus on a mouse
    // click, so make sure it does
    onscreen_canvas.addEventListener("mousedown", function(event) {
        onscreen_canvas.focus();
    });

    // In our dialog boxes, Return and Escape should be like pressing
    // OK and Cancel respectively. A dialog with only an OK button
    // closes with it on Escape too. Only a C config dialog launched
    // without its own functions goes straight to command(3) and (4).
    document.addEventListener("keydown", function(event) {

        if (dlg_dimmer !== null && event.keyCode == 13) {
            if (dlg_ok_function !== null) {
                dlg_ok_function(event);
            } else {
                for (var i in dlg_return_funcs)
                    dlg_return_funcs[i]();
                command(3);
            }
            event.preventDefault();
            event.stopPropagation();
        }

        if (dlg_dimmer !== null && event.keyCode == 27) {
            if (dlg_cancel_function !== null)
                dlg_cancel_function(event);
            else if (dlg_ok_function !== null)
                dlg_ok_function(event);
            else
                command(4);
            event.preventDefault();
            event.stopPropagation();
        }
    }, true);

    // Arrange that the softkey labels are clickable.  This logically
    // belongs as a click handler, but by the time the click event
    // fires, the input focus is in the wrong place.
    function button_to_key(key) {
        return function(mevent) {
            mevent.stopPropagation();
            mevent.preventDefault();
            var kevent = new KeyboardEvent("keydown", {
                key: key, view: window, bubbles: true});
            document.activeElement.dispatchEvent(kevent);
        };
    }
    for (var elem of document.querySelectorAll(".lsk"))
        elem.addEventListener("mousedown", button_to_key("SoftLeft"));
    for (var elem of document.querySelectorAll(".csk"))
        elem.addEventListener("mousedown", button_to_key("Enter"));
    for (var elem of document.querySelectorAll(".rsk"))
        elem.addEventListener("mousedown", button_to_key("SoftRight"));

    document.addEventListener("keydown", function(event) {
        // Key to open the menu on KaiOS.
        if ((event.key == "SoftRight" || event.key == "F10") &&
            !menuform.contains(document.activeElement)) {
            menuform.querySelector("li div, li button").focus();
            event.preventDefault();
            event.stopPropagation();
        }
    });

    // Handle "copy" actions.  Browsers don't reliably target the
    // "copy" event at the canvas when it's focused.  Firefox 102
    // targets the containing <div> while Chromium 114 targets the
    // <body>.  So we catch the event at the document level and work
    // out if it's relevant ourselves.
    var get_text_format = Module.cwrap('get_text_format', 'number', []);
    var free_text_format = Module.cwrap('free_text_format', 'void', ['number']);
    document.addEventListener("copy", function(event) {
        // Make sure the target is an ancestor of the canvas.  And if
        // there's a selection assume the user wants to copy that and
        // not the puzzle.
        if (event.target.contains(onscreen_canvas) &&
            window.getSelection().isCollapsed) {
            var ptr = get_text_format();
            event.clipboardData.setData('text/plain', UTF8ToString(ptr));
            event.preventDefault();
            free_text_format(ptr);
        }
    });

    // Event handler to fake :focus-within on browsers too old for
    // it (like KaiOS 2.5).  Browsers without :focus-within are also
    // too old for focusin/out events, so we have to use focus events
    // which don't bubble but can be captured.
    //
    // A button losing focus because it was disabled doesn't generate
    // a blur event, so we do this entirely in the focus handler.
    document.documentElement.addEventListener("focus", function(event) {
        for (var elem = event.target; elem; elem = elem.parentElement)
            elem.classList.add("focus-within");
        for (elem of
             Array.from(document.getElementsByClassName("focus-within")))
            if (!elem.contains(event.target))
                elem.classList.remove("focus-within");
        // Focus coming back into the menus lets them open again.
        if (menuform.contains(event.target))
            menuform.classList.remove("dismissed");
    }, true);

    // Focus can also leave for nothing at all, as when clicking outside
    // a menu puts it on the page body, and then no focus event follows
    // to clear the classes. So after each blur, once focus has settled,
    // clear them if it's on the body. (Clearing them during the blur
    // would hide a submenu that focus is just moving into.)
    document.documentElement.addEventListener("blur", function(event) {
        setTimeout(function() {
            var active = document.activeElement;
            if (active !== null && active !== document.body)
                return;
            for (var elem of
                 Array.from(document.getElementsByClassName("focus-within")))
                elem.classList.remove("focus-within");
        }, 0);
    }, true);

    // Choosing an item in a submenu closes the menus at once, even with
    // the mouse still over them. They open on hover again once it has
    // left the menu bar, or as soon as anything in them gains focus.
    menuform.addEventListener("click", function(event) {
        if (event.target.closest("li li") &&
            event.target.closest("button, input"))
            menuform.classList.add("dismissed");
    });
    menuform.addEventListener("mouseleave", function(event) {
        menuform.classList.remove("dismissed");
    });

    // Set up the function pointers we haven't already grabbed. 
    dlg_return_sval = Module.cwrap('dlg_return_sval', 'void',
                                   ['number','string']);
    dlg_return_ival = Module.cwrap('dlg_return_ival', 'void',
                                   ['number','number']);
    timer_callback = Module.cwrap('timer_callback', 'void', ['number']);
    prefs_load_callback = Module.cwrap('prefs_load_callback', 'void',
                                       ['number','number']);

    if (resizable_div !== null) {
        // The resize handle is part of Board Zoom (Spec 0010
        // Requirement 21): dragging it zooms the board continuously,
        // and it snaps to a step when let go. Right-clicking it gives
        // 100%. Neither makes the size the mid end's preferred one, so
        // 100% never drifts.
        var resize_handle = document.getElementById("resizehandle");
        var resize_xbase = null, resize_ybase = null, restore_pending = false;
        var resize_xoffset = null, resize_yoffset = null;
        resize_handle.oncontextmenu = function(event) { return false; }
        resize_handle.onpointerdown = function(event) {
            resize_handle.setPointerCapture(event.pointerId);
        }
        resize_handle.onmousedown = function(event) {
            if (event.button == 0) {
                var xy = element_coords(onscreen_canvas);
                resize_xbase = xy.x + onscreen_canvas.offsetWidth / 2;
                resize_ybase = xy.y;
                resize_xoffset =
                    xy.x + onscreen_canvas.offsetWidth - event.pageX;
                resize_yoffset =
                    xy.y + onscreen_canvas.offsetHeight - event.pageY;
                board_zoom_drag_start();
            } else {
                restore_pending = true;
            }
            set_capture(resize_handle, event);
            event.preventDefault();
        };
        window.addEventListener("mousemove", function(event) {
            if (resize_xbase !== null && resize_ybase !== null) {
                // The board stays centred, so its width grows by twice
                // the drag across.
                board_zoom_drag_to(
                    (event.pageX + resize_xoffset - resize_xbase) * 2,
                    event.pageY + resize_yoffset - resize_ybase);
                event.preventDefault();
                // Chrome insists on selecting text during a resize drag
                // no matter what I do
                if (window.getSelection)
                    window.getSelection().removeAllRanges();
                else
                    document.selection.empty();        }
        });
        window.addEventListener("mouseup", function(event) {
            if (resize_xbase !== null && resize_ybase !== null) {
                resize_xbase = null;
                resize_ybase = null;
                board_zoom_drag_end();
                onscreen_canvas.focus(); // return focus to the puzzle
                event.preventDefault();
            } else if (restore_pending) {
                // If you have the puzzle at larger than normal size and
                // then right-click to restore, I haven't found any way to
                // stop Chrome and IE popping up a context menu on the
                // revealed piece of document when you release the button
                // except by putting the actual restore into a setTimeout.
                // Gah.
                setTimeout(function() {
                    restore_pending = false;
                    board_zoom_actual_size();
                }, 20);
                event.preventDefault();
            }
        });
    }

    var rescale_puzzle = Module.cwrap('rescale_puzzle', 'void', []);
    /*
     * If the puzzle is sized to fit the page, try to detect changes
     * of size of the containing element.  Ideally this would use a
     * ResizeObserver on the containing_div, but I want this to work
     * on KaiOS 2.5, which doesn't have ResizeObserver.  Instead we
     * watch events that might indicate that the div has changed size.
     */
    if (containing_div !== null) {
        var resize_handler = function(event) {
            rescale_puzzle();
        }
        window.addEventListener("resize", resize_handler);
        // Also catch the point when the document finishes loading,
        // since sometimes we seem to get the div's size too early.
        window.addEventListener("load", resize_handler);
    }

}

function post_init() {
    /*
     * Arrange to detect changes of device pixel ratio.  Adapted from
     * <https://developer.mozilla.org/en-US/docs/Web/API/Window/
     * devicePixelRatio> (CC0) to work on older browsers.
     */
    var rescale_puzzle = Module.cwrap('rescale_puzzle', 'void', []);
    var mql = null;
    var update_pixel_ratio = function() {
        var dpr = window.devicePixelRatio;
        if (mql !== null)
            mql.removeListener(update_pixel_ratio);
        mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
        mql.addListener(update_pixel_ratio);
        rescale_puzzle();
    }

    update_pixel_ratio();
    // If we get here with everything having gone smoothly, i.e.
    // we haven't crashed for one reason or another during setup, then
    // it's probably safe to hide the 'sorry, no puzzle here' div and
    // show the div containing the actual puzzle.
    var apology = document.getElementById("apology");
    if (apology !== null) apology.style.display = "none";
    document.getElementById("puzzle").style.display = "";
    // Zoom to Fit and the tile rule could only estimate their area
    // while the puzzle was hidden.
    board_zoom_relayout();
    board_overlay_fit();

    // Default to giving keyboard focus to the puzzle.
    onscreen_canvas.focus();
}
