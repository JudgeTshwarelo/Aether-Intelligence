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

lets look at this folder "C:\Users\senoa\Desktop\CODING ACTIVITIES\Final Aether Traffic Congestion\Aether Digital Twin 4 2" and right now the glb map is not loading and fps can reach upto 60 lets fix the map site and keep the fps at lowest 50










https://github.com/JudgeTshwarelo/Aether-Intelligence-Robo-rumble-26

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
│   │   index original.html
│   │   index.html
│   │   
│   ├───cars
│   │       2010_lamborghini_sesto_elemento_-_scpd_police.glb
│   │       64 Truck.glb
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






