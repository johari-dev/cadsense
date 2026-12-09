FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");

// A fix for "hole too close to the edge" on the bolt-circle corpus plate (x 0..100, y 0..60,
// z 0..10 mm): cuts a 6 mm hole at x = 80 mm, 17 mm from the right edge. Used with checks.json to
// show a fix's checks; see FeatureScript.md, "Checks".
annotation { "Feature Type Name" : "Hole" }
export const hole = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Distance from left edge" }
        isLength(definition.x, { (millimeter) : [3, 80, 97] } as LengthBoundSpec);
    }
    {
        fCylinder(context, id + "tool", {
                "topCenter" : vector(definition.x, 30 * millimeter, 12 * millimeter),
                "bottomCenter" : vector(definition.x, 30 * millimeter, -2 * millimeter),
                "radius" : 3 * millimeter });
        opBoolean(context, id + "cut", {
                "tools" : qCreatedBy(id + "tool", EntityType.BODY),
                "targets" : qCreatedBy(makeId("Base"), EntityType.BODY),
                "operationType" : BooleanOperationType.SUBTRACTION });
    });
