# Cadsense Bridge for Fusion

A Fusion add-in that takes plates from Cadsense's Plate export panel. **Open in Fusion** builds the
plate as a solid (outline, holes, cutouts, and pockets at their depths) and adds a milling setup with
stock and an origin. It adds no operations: pick tools, make toolpaths, add tabs, and post G-code in
Fusion as usual, and check the part there before cutting.

Sending the same plate again rebuilds the open document that holds it. The rebuild replaces the
setup too, so operations added to it in Fusion are lost.

## Install

The Plate export panel offers this folder as a zip when it cannot reach Fusion.

1. Unzip `CadsenseBridge.zip`. Keep the `CadsenseBridge` folder whole.
2. In Fusion, open **Utilities > Add-Ins > Scripts and Add-Ins**.
3. Click **+** next to **My Add-Ins** and pick the `CadsenseBridge` folder.
4. Select **CadsenseBridge**, click **Run**, and tick **Run on Startup**.

Fusion has to run on the computer whose browser or desktop app shows Cadsense. The add-in listens on
`127.0.0.1:27190` and nowhere else.

## What it builds

- **Body**: the plate extruded to its thickness, with pockets cut to their floors and holes and
  cutouts cut through.
- **Setup**: the plate in a sheet with 0.25" of stock on each side, zeroed at the stock's top corner
  (`top 1`). Change either in Fusion.

Outlines come from the part mesh, so curved edges arrive as short straight segments. Holes are true
circles.

## Versions

Cadsense and the add-in agree on a request format (`API` in `CadsenseBridge.py`). When they differ,
Cadsense asks for the new add-in instead of sending the plate.
