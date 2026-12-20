# Cadsense Bridge for Fusion

A Fusion add-in that takes plates from Cadsense's DXF panel. **Open in Fusion** builds the
plate as a solid (outline, holes, cutouts, and pockets at their depths) and adds a milling setup with
stock and an origin. It adds no operations: pick tools, make toolpaths, add tabs, and post G-code in
Fusion as usual, and check the part there before cutting.

Every send opens a new document. Sending a plate again leaves existing designs, setups and
toolpaths intact.

## Install

The DXF panel offers this folder as a zip when it cannot reach Fusion.

1. Unzip `CadsenseBridge.zip`. Keep the `CadsenseBridge` folder whole.
2. In Fusion, open **Utilities > Add-Ins > Scripts and Add-Ins**.
3. Click **+** next to **My Add-Ins** and pick the `CadsenseBridge` folder.
4. Select **CadsenseBridge**, click **Run**, and tick **Run on Startup**.

Fusion has to run on the computer whose browser or desktop app shows Cadsense. The add-in listens on
`127.0.0.1:27190`. It accepts browser requests from the Cadsense desktop app and local
development servers on localhost or 127.0.0.1. Remote browser origins are blocked. This check
does not authenticate local programs.

When upgrading from version 0.2, stop the old add-in, replace its folder and start the new
version. The app will refuse to send a plate to the older version.

## What it builds

- **Body**: the plate extruded to its thickness, with pockets cut to their floors and holes and
  cutouts cut through.
- **Setup**: the plate in a sheet with 0.25" of stock on each side, zeroed at the stock's top corner
  (`top 1`). Change either in Fusion. The add-in selects the setup when it finishes, so Fusion
  shows where to add operations.

Outlines come from the part mesh, so curved edges arrive as short straight segments. Holes are true
circles.

## Troubleshooting

- **"Fusion did not start the build."** Fusion runs no add-in job while one of its dialogs is open,
  such as a sign-in, trial, or Recovered Documents prompt. Close it in Fusion and send the plate
  again.
- **Fusion fails to start with "Entry Point Not Found" in `third_party_icu_icui18n.dll`.** Fusion was
  started from a WSL shell. Windows starts programs launched from WSL with "Prefer System32
  images" on, which loads Windows' own `icuuc.dll` instead of Fusion's. Start Fusion from the Start
  menu instead.

## Versions

Cadsense and the add-in agree on a request format (`API` in `CadsenseBridge.py`). When they differ,
Cadsense asks for the new add-in instead of sending the plate.
