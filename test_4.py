# Python libraries I use
import pandas as pd
from dash import dcc, html, Input, Output, State
import folium
from folium.plugins import MarkerCluster
from dash import Dash
import dash

# CSV we get loaded 
store_df = pd.read_csv("NACS_C_Store_Locations.csv")
store_df[["latitude", "longitude"]] = store_df["Latitude, Longitude"].str.split(",", expand=True).astype(float)

# Placeholder for Offer column for now 
if 'Offer' not in store_df.columns:
    store_df['Offer'] = pd.NA 

# Add a State function for the map 
if 'State' not in store_df.columns:
    store_df['State'] = store_df['Address'].str.extract(r',\s*([A-Z]{2})\s*\d{5}')

## This is all the map code below:

stores = []
for _, row in store_df.iterrows():
    if pd.notnull(row['Store #']):
        store_name = f"{row['Brand']} #{int(row['Store #'])}"
    else:
        store_name = row['Brand']

    store_address = row["Address"] if pd.notnull(row["Address"]) else "No address provided"

    stores.append({
        "name": store_name,
        "lat": row["latitude"],
        "lon": row["longitude"],
        "address": store_address,
        "brand": row['Brand'],
        "state": row['State'],
        "offer": row['Offer']
    })

# Dash app function
app = Dash(__name__)
server = app.server  # for deployment

# Folium map HTML
def generate_map(filtered_stores):
    m = folium.Map(location=[37.0902, -95.7129], zoom_start=4, tiles="cartodbpositron")
    marker_cluster = MarkerCluster().add_to(m)

    for store in filtered_stores:
        popup_text = f"""
        <div style='font-family: Arial; font-size: 14px;'>
            <b style='color: #2C3E50;'>{store['name']}</b><br>
            <span style='color: #00796B;'>Address:</span><br>{store['address']}
        </div>
        """
        folium.Marker(
            location=[store["lat"], store["lon"]],
            popup=folium.Popup(popup_text, max_width=300, auto_pan=False),
            icon=folium.Icon(color="green", icon="info-sign")
        ).add_to(marker_cluster)

    return m._repr_html_()

map_html = generate_map(stores)

# Dropdown options
brand_options = [{'label': brand, 'value': brand} for brand in sorted(store_df['Brand'].dropna().unique())]
state_options = [{'label': state, 'value': state} for state in sorted(store_df['State'].dropna().unique())]

# App layout
app.layout = html.Div([
    html.Div([
        html.H1("NACS Foundation: 24/7 Response Dashboard", style={
            "text-align": "center",
            "color": "#fff",
            "font-size": "36px",
            "font-weight": "bold",
            "margin": "0"
        })
    ], style={
        "background": "linear-gradient(90deg, #004c97, #5dc000)",
        "padding": "10px",
        "box-shadow": "0px 4px 10px rgba(0,0,0,0.3)",
    }),

    # Search & Filter Bar
    html.Div([
        dcc.Input(
            id='search-input',
            type='text',
            placeholder='Search by store name or address...',
            debounce=True,
            style={"width": "35%", "marginRight": "10px", "padding": "8px"}
        ),
        dcc.Dropdown(
            id='brand-dropdown',
            options=brand_options,
            placeholder="Filter by store brand",
            style={"width": "25%", "marginRight": "10px"}
        ),
        dcc.Dropdown(
            id='state-dropdown',
            options=state_options,
            placeholder="Filter by U.S. state",
            style={"width": "25%"}
        ),
    ], style={
        "display": "flex",
        "flexWrap": "wrap",
        "justifyContent": "center",
        "padding": "10px",
        "backgroundColor": "#f9f9f9",
        "borderBottom": "1px solid #ccc"
    }),

    # Map display
    html.Div([
        html.Iframe(id='map', srcDoc=map_html, width="100%", height="100%", style={
            "border": "none",
            "border-radius": "10px",
            "box-shadow": "0px 0px 15px rgba(0, 0, 0, 0.3)"
        }),
    ], style={
        "width": "100%",
        "height": "75vh"
    }),

    # 24/7 Offer Content (only tab left)
    html.Div([
        html.Div([
            html.H2("24/7 Day – Honoring Local Heroes", style={
                "color": "#004c97", "padding": "16px", "textAlign": "center"
            }),
            html.Div([
                html.P("Every July 24 (24/7 Day), the NACS Foundation unites convenience stores across America in recognizing first responders, medical personnel and American Red Cross volunteers who work around the clock, 24/7, to serve our communities to ensure people don’t face emergencies alone."),
                html.P("The annual event helps raise awareness and donations for the urgent humanitarian needs of the American Red Cross and spotlights our industry’s important role in supporting local heroes and the communities we serve."),
                html.P("Emergencies don’t take a break. Helping people during crises is at the heart of the Red Cross mission, and the need is constant, considering that more than 30,000 people a day on average receive Red Cross support — whether they need lifesaving blood, relief after a disaster, support with the challenges of military life, skills that save lives or international humanitarian aid."),
                html.P("And when communities need essentials, c-stores are there too, often among the only retailers that remain open in a crisis."),
                html.A("Donate to the Red Cross", href="https://www.redcross.org/donate/cm/nacs-pub.html/", target="_blank", style={
                    "display": "inline-block",
                    "padding": "12px 28px",
                    "marginTop": "20px",
                    "backgroundColor": "#e01b24",
                    "color": "white",
                    "textDecoration": "none",
                    "borderRadius": "999px",
                    "fontWeight": "bold",
                    "fontSize": "16px"
                })
            ], style={
                "fontSize": "16px",
                "lineHeight": "1.6"
            }),
        ], style={
            "maxWidth": "1366px",
            "padding": "60px 80px",
            "margin": "auto",
            "fontFamily": "Gotham, sans-serif"
        })
    ])
])

# Callbacks
@app.callback(
    Output('map', 'srcDoc'),
    Input('search-input', 'value'),
    Input('brand-dropdown', 'value'),
    Input('state-dropdown', 'value')
)
def update_map(search_text, selected_brand, selected_state):
    filtered = stores

    if search_text:
        search_text = search_text.lower()
        filtered = [s for s in filtered if search_text in s['address'].lower() or search_text in s['name'].lower()]

    if selected_brand:
        filtered = [s for s in filtered if s['brand'] == selected_brand]

    if selected_state:
        filtered = [s for s in filtered if s['state'] == selected_state]

    return generate_map(filtered)

if __name__ == '__main__':
    app.run(debug=True)


