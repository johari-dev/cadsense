"""Cadsense Bridge: opens plates sent from Cadsense's Plate export panel as Fusion documents.

Cadsense posts a plate (outline, holes, cutouts, pockets, all in inches) to
http://127.0.0.1:27190/plates. The add-in builds the plate as a solid and adds a milling setup with
stock and an origin, but no operations. Tools, feeds, toolpaths, and posting stay in Fusion, where
the user checks the part before cutting.

Fusion's API only runs on its main thread, so the HTTP thread hands each job over through a custom
event and waits for the answer. Jobs run one at a time.
"""

import json
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import adsk.cam
import adsk.core
import adsk.fusion

PORT = 27190
# The request format. Cadsense checks it on /health and sends it with every plate, so an add-in
# from another version asks to be replaced instead of building the wrong thing.
API = 2
EVENT_ID = "cadsense-bridge-job"
ATTRIBUTE_GROUP = "cadsense"
CM = 2.54  # Fusion's API works in centimetres; Cadsense sends inches.
STOCK_MARGIN = 0.25  # inches of sheet left around the plate on each side
# A plate builds in about a second. Fusion runs no add-in job while one of its dialogs is open
# (a sign-in, trial, or document recovery prompt), so a long wait means a dialog, not a big plate.
BUILD_TIMEOUT = 60  # seconds

app = adsk.core.Application.get()
handlers = []
server = None
jobs = {}
job_lock = threading.Lock()


class JobError(Exception):
    """A failure to show the user as it is, without a traceback."""


# ---------------------------------------------------------------------------------------------
# HTTP: runs on its own thread and never touches the Fusion API.


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    # Any page may call the bridge: it only builds documents, and only on this computer. Chrome
    # asks before a page reaches a local address, which is what Allow-Private-Network answers.
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"ok": True, "api": API})
        else:
            self._send(404, {"error": "Not found."})

    def do_POST(self):
        if self.path != "/plates":
            self._send(404, {"error": "Not found."})
            return
        try:
            job = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        except ValueError:
            self._send(400, {"error": "The plate was not valid JSON."})
            return
        if job.get("api") != API:
            self._send(
                409,
                {"error": "This Cadsense Bridge is out of date. Download it again from Cadsense."},
            )
            return
        # One job at a time: Fusion builds one document before starting the next.
        with job_lock:
            key = str(id(job))
            entry = {"job": job, "done": threading.Event(), "status": 500, "body": None}
            jobs[key] = entry
            app.fireCustomEvent(EVENT_ID, key)
            finished = entry["done"].wait(BUILD_TIMEOUT)
            jobs.pop(key, None)
        if not finished:
            self._send(
                504,
                {"error": "Fusion did not start the build. Close any open dialog in Fusion and try again."},
            )
        else:
            self._send(entry["status"], entry["body"])

    def log_message(self, *args):
        pass


class JobHandler(adsk.core.CustomEventHandler):
    """Runs a job on Fusion's main thread and hands the answer back to the HTTP thread."""

    def notify(self, args):
        entry = jobs.get(args.additionalInfo)
        if not entry:
            return
        try:
            entry["body"] = build_plate(entry["job"])
            entry["status"] = 200
        except JobError as error:
            entry["body"] = {"error": str(error)}
            entry["status"] = 422
        except Exception:
            # The last line names the failure; the whole trace goes to Fusion's text commands.
            trace = traceback.format_exc()
            print(trace)
            entry["body"] = {"error": "The bridge failed: " + trace.strip().splitlines()[-1]}
            entry["status"] = 500
        finally:
            entry["done"].set()


def run(context):
    global server
    try:
        event = app.registerCustomEvent(EVENT_ID)
        handler = JobHandler()
        event.add(handler)
        handlers.append(handler)
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
    except Exception:
        app.userInterface.messageBox("Cadsense Bridge could not start:\n" + traceback.format_exc())


def stop(context):
    if server:
        server.shutdown()
        server.server_close()
    app.unregisterCustomEvent(EVENT_ID)
    handlers.clear()


# ---------------------------------------------------------------------------------------------
# Fusion work: runs on the main thread.


def build_plate(job):
    """Builds one plate and an empty milling setup. The job is Cadsense's PlateGeometry."""
    doc, replaced = open_document(job["key"])
    design = adsk.fusion.Design.cast(doc.products.itemByProductType("DesignProductType"))
    design.fusionUnitsManager.distanceDisplayUnits = adsk.fusion.DistanceUnits.InchDistanceUnits
    if replaced:
        clear_document(doc, design)

    body = build_body(design.rootComponent, job["plate"])
    app.userInterface.workspaces.itemById("CAMEnvironment").activate()
    cam = adsk.cam.CAM.cast(doc.products.itemByProductType("CAMProductType"))
    setup = create_setup(cam, body, job["name"])
    # Selecting the setup opens it in the Browser, where the user adds operations.
    selections = app.userInterface.activeSelections
    selections.clear()
    selections.add(setup)
    app.activeViewport.fit()
    return {"replaced": replaced}


def open_document(key):
    """The open document that holds this plate, activated, or a new one tagged with the key."""
    for i in range(app.documents.count):
        doc = app.documents.item(i)
        attribute = doc.attributes.itemByName(ATTRIBUTE_GROUP, "plate")
        if attribute and attribute.value == key:
            doc.activate()
            return doc, True
    doc = app.documents.add(adsk.core.DocumentTypes.FusionDesignDocumentType)
    doc.attributes.add(ATTRIBUTE_GROUP, "plate", key)
    return doc, False


def clear_document(doc, design):
    """Removes the last build: its setups first, since they point at the body."""
    cam = adsk.cam.CAM.cast(doc.products.itemByProductType("CAMProductType"))
    if cam:
        for setup in [cam.setups.item(i) for i in range(cam.setups.count)]:
            setup.deleteMe()
    app.userInterface.workspaces.itemById("FusionSolidEnvironment").activate()
    design.timeline.moveToBeginning()
    design.timeline.deleteAllAfterMarker()


def point(x, y):
    return adsk.core.Point3D.create(x * CM, y * CM, 0)


def value(inches):
    return adsk.core.ValueInput.createByReal(inches * CM)


def draw_polygon(sketch, polygon):
    """A closed chain of lines through the points, sharing endpoints so it makes a profile."""
    lines = sketch.sketchCurves.sketchLines
    points = [p for i, p in enumerate(polygon) if i == 0 or p != polygon[i - 1]]
    first = lines.addByTwoPoints(point(*points[0]), point(*points[1]))
    last = first
    for p in points[2:]:
        last = lines.addByTwoPoints(last.endSketchPoint, point(*p))
    lines.addByTwoPoints(last.endSketchPoint, first.startSketchPoint)


def new_sketch(component, draw):
    sketch = component.sketches.add(component.xYConstructionPlane)
    sketch.isComputeDeferred = True
    draw(sketch)
    sketch.isComputeDeferred = False
    return sketch


def largest_profile(sketch, loops=None):
    """The sketch's largest profile, or its largest with this many loops (a pocket and islands)."""
    profiles = [sketch.profiles.item(i) for i in range(sketch.profiles.count)]
    if loops is not None:
        profiles = [p for p in profiles if p.profileLoops.count == loops] or profiles
    if not profiles:
        raise JobError("A plate outline did not close in Fusion.")
    return max(profiles, key=lambda p: p.areaProperties().area)


def cut(component, body, profile, top, depth):
    """Cuts a profile sketched at z = 0 from `top` down by `depth` inches."""
    extrudes = component.features.extrudeFeatures
    cut_input = extrudes.createInput(profile, adsk.fusion.FeatureOperations.CutFeatureOperation)
    cut_input.startExtent = adsk.fusion.OffsetStartDefinition.create(value(top))
    cut_input.setOneSideExtent(
        adsk.fusion.DistanceExtentDefinition.create(value(depth)),
        adsk.fusion.ExtentDirections.NegativeExtentDirection,
    )
    cut_input.participantBodies = [body]
    extrudes.add(cut_input)


def build_body(component, plate):
    """The plate solid: the outline extruded to thickness, then every feature cut from it."""
    thickness = plate["thickness"]
    outline = new_sketch(component, lambda s: draw_polygon(s, plate["outline"]))
    body = (
        component.features.extrudeFeatures.addSimple(
            largest_profile(outline),
            value(thickness),
            adsk.fusion.FeatureOperations.NewBodyFeatureOperation,
        )
        .bodies.item(0)
    )
    body.name = "Plate"
    # Pockets from the top down, so a pocket inside another is cut from the outer one's floor.
    pockets = sorted(
        (f for f in plate["features"] if f["kind"] == "pocket"), key=lambda f: -f["top"]
    )
    for pocket in pockets:

        def draw(sketch, pocket=pocket):
            draw_polygon(sketch, pocket["polygon"])
            for island in pocket["islands"]:
                draw_polygon(sketch, island)

        sketch = new_sketch(component, draw)
        profile = largest_profile(sketch, loops=1 + len(pocket["islands"]))
        cut(component, body, profile, pocket["top"], pocket["top"] - pocket["floor"])
    # Holes and cutouts go all the way through; above a pocket floor there is nothing left to cut.
    for feature in plate["features"]:
        if feature["kind"] == "hole":
            draw = lambda s, f=feature: s.sketchCurves.sketchCircles.addByCenterRadius(
                point(*f["center"]), f["diameter"] / 2 * CM
            )
        elif feature["kind"] == "cutout":
            draw = lambda s, f=feature: draw_polygon(s, f["polygon"])
        else:
            continue
        sketch = new_sketch(component, draw)
        cut(component, body, largest_profile(sketch), thickness, thickness)
    return body


def create_setup(cam, body, name):
    """A milling setup on the plate in a sheet with a margin, zeroed at the stock's top corner.

    It has no operations: the user adds tools, toolpaths, and tabs in Fusion.
    """
    setup_input = cam.setups.createInput(adsk.cam.OperationTypes.MillingOperation)
    setup_input.models = [body]
    setup_input.stockMode = adsk.cam.SetupStockModes.RelativeBoxStock
    parameters = setup_input.parameters
    for parameter, expression in (
        ("job_stockOffsetMode", "'simple'"),
        ("job_stockOffsetSides", f"{STOCK_MARGIN} in"),
        ("job_stockOffsetTop", "0 in"),
        ("job_stockOffsetBottom", "0 in"),
        ("wcs_origin_boxPoint", "'top 1'"),
    ):
        # Stock and origin are conveniences: Fusion's defaults still make a working setup.
        try:
            parameters.itemByName(parameter).expression = expression
        except Exception:
            pass
    setup = cam.setups.add(setup_input)
    setup.name = name
    return setup
