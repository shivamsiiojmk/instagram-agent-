import requests

niche = "fitness"
country = "USA"

url = f"http://localhost:3000/search?niche={niche}&country={country}"
res = requests.get(url)

if res.ok:
    data = res.json()
    print(f"Found {len(data['results'])} profiles:")
    for p in data['results']:
        print(p)
else:
    print("Error:", res.text)
