# start the server

```text
uvicorn backend.main:app --reload
```

## Run

From this folder, install the Python requirements and start the app:

```powershell
py -m pip install -r requirements.txt
py -m uvicorn backend.main:app --reload
```

The default page (`/`) is `frontend/index.html`. It loads the Polokwane 3D
basemap from `frontend/models/polokwane/polokwane-road.glb` and overlays the
local road graph and signal data from the same directory. Map layers can be
toggled in the traffic network panel, and the standalone `/map.html` URL
redirects to the dashboard. The GLB uses metre-space geometry, configured by
`map_model.metres_per_unit` in `frontend/models/polokwane/meta.json`. FPS depends
on the user's hardware; the scene uses a one-to-one pixel ratio and disables
antialiasing to reduce GPU load.

The frontend reuses the road graph already loaded with the map instead of
fetching duplicate node and edge lists from the API. Main arterial roads and
city exits are orange; heavily occupied or stopped roads turn red.

## Traffic and signals

The traffic simulation starts at moderate (50%) congestion with 50 cars
(including five randomly distributed GLB vehicles; lightweight cars queue
while the showcase cars move) and gradually adds the remaining fleet over 60
simulation seconds. Road congestion rises over the same interval, changing
from orange to red as traffic builds. At the end of the buildup, up to 1,000
cars occupy the
arterial network, with at least one vehicle per segment and spaced queue cars
where road length permits; the resulting gridlock remains stopped. Fake cars
use a pair of lightweight instanced meshes. The original GLB detail is retained
for the selected/followed car and nearby cars; distant showcase vehicles use a
simple visual proxy.
Cars brake for red/amber signals and for nearby vehicles in the same lane,
including across connected road segments. The right-side picker lists only the
five GLB cars. Vehicle positions and headings use the projected direction of
each road segment, so cars track its angle and lane offset through bends.
The dashboard congestion percentage and jammed-road count are calculated over
arterial segments, not the entire local street network. Render resolution
scales down further on slower devices to preserve frame responsiveness.
Signalized intersections alternate green between
non-conflicting road directions, with an amber phase and an all-red clearance.
Per-approach signal states are included in `/api/signals` and the WebSocket
state frames.

## How to extract folder structure 

```text
cd C:\Users\senoa\Desktop\CODING ACTIVITIES\Final Aether Traffic Congestion\Aether Digital Twin 4 2
```
```text
tree /F
```

```text

C:.
│   README.md
│   structure.txt
│   
├───backend
│   │   main.py
│   │   __init__.py
│   │   
│   ├───geo
│   │   │   road_network.py
│   │   │   signals.py
│   │   │   
│   │   └───__pycache__
│   │           road_network.cpython-312.pyc
│   │           road_network.cpython-313.pyc
│   │           signals.cpython-313.pyc
│   │           
│   ├───intelligence
│   │   │   congestion.py
│   │   │   __init__.py
│   │   │   
│   │   └───__pycache__
│   │           congestion.cpython-313.pyc
│   │           __init__.cpython-312.pyc
│   │           __init__.cpython-313.pyc
│   │           
│   ├───simulation
│   │   │   traffic.py
│   │   │   __init__.py
│   │   │   
│   │   └───__pycache__
│   │           car.cpython-312.pyc
│   │           traffic.cpython-312.pyc
│   │           traffic.cpython-313.pyc
│   │           __init__.cpython-312.pyc
│   │           __init__.cpython-313.pyc
│   │           
│   └───__pycache__
│           main.cpython-312.pyc
│           main.cpython-313.pyc
│           __init__.cpython-312.pyc
│           __init__.cpython-313.pyc
│           
├───frontend
│   │   index.html
│   │   
│   ├───cars
│   │       2010_lamborghini_sesto_elemento_-_scpd_police.glb
│   │       64 Truck.glb
│   │       copia bus.glb
│   │       DAF Truck.glb
│   │       Formula F1.glb
│   │       Mercedes Benz.glb
│   │       police_car.glb
│   │       
│   ├───css
│   │       style.css
│   │       
│   ├───files
│   │       aether-logo.png
│   │       capetown drive.mp4
│   │       gauteng drive.mp4
│   │       
│   ├───js
│   │       car-mesh.js
│   │       cars.js
│   │       city-loader.js
│   │       congestion-overlay.js
│   │       digital-twin.js
│   │       main.js
│   │       map-click.js
│   │       materials.js
│   │       procedural-map.js
│   │       roads-overlay.js
│   │       traffic-lights.js
│   │       ui.js
│   │       
│   └───models
│       │   locations.json
│       │   
│       └───polokwane
│               meta.json
│               osm_raw.json
│               polokwane-road.glb
│               roads.json
│               roads_osm.geojson
│               signals.json
│               signals_osm.geojson
│               
└───tools
        build_roads_json.py
        build_signals_json.py
        extract_roads.py
        fetch_osm_roads.py
        
```