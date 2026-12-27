# How the bot plans a building

## One design request per new plot

The bot chooses the building and finds the plot in code. It records the request in world memory before sending it. If the save fails, it sends nothing. If the bot restarts with a request recorded and no drawing, it uses a local plan. A failed or incomplete response also leads to a local plan. The bot still checks its building budget before starting a new project.

| Building | What the model supplies | What the bot plans locally |
| --- | --- | --- |
| Field shed | Name and style | Mill sails over a striped awning, indoor composters, smoker and crop storage |
| Smelting house | Name and style | Twin chimneys, solid floor, furnace row and a work island where it fits |
| Workshop | Name and style | Work area, blast furnaces and storage |
| Storehouse | Name and style | Covered loading balcony, internal stairs, storage on both floors and a silo where it fits |
| Other buildings, including the first home and library | A custom exterior and room plan | Orientation, furniture that fits, lighting and a fallback drawing |

Style covers the roof, wall material, windows, trim and porch. A style request is shorter than a full block drawing. The amount of text and the cost of a request can still vary. The village square has its own request. Planning furniture for an older home uses no model calls.

## How the rooms are laid out

The entrance sets the direction of the room. The bot reserves the doorways, stairs, landings and reading aisle first. It groups the equipment for each job along a wall, leaving a place to stand in front. It checks upper floors separately so a covered balcony does not become a storeroom. The granary has storage upstairs as well as a packing floor below.

A large smelting room can take a stonecutter and smithing table on an island. The bot leaves a passage all the way around it. A home can fit a pair of seats around a table, a short carpet and a bed. The library keeps the space between the shelves clear for enchanting. Wall torches light the floors and leave chest lids free.

The local drawings use the plot size, timber and stock to choose their details. A small plot can lose the silo or dormers. The bot can substitute materials during construction. A preview shows the planned blocks before those changes.

## Before construction

The bot turns the entrance toward the place the building serves. It checks the shell and furniture together, including what supports each block. It traces the outside with doors closed, then looks for a route from the ground entrance to the workstations and storage. It checks headroom, steps, chest lids, indoor lighting and the equipment the building needs. The library keeps space for a reading aisle.

If a layout fails, the bot tries the same walls without optional furniture. If that fails too, it tries a local drawing. Both must pass the same checks. If neither passes, the plot stays pending. These checks use no model calls.

## Before completion

The bot checks the plan again with the blocks it substituted or left out. It checks the foundation, walks in, opens each chest and barrel and walks back out. One successful visit covers both halves of a double chest.

A failed inspection leaves the job open with a reason in its progress report. The bot can retry on the next game day. It can put missing pieces in empty spaces and leaves player changes alone. A persistent obstruction can keep the job open until the route is clear.

These rules apply to new plans. Existing buildings keep their layouts. A job already in progress keeps its old floor plan and still checks storage before completion.
