import { evalUser, userFromToken, type Profile } from "../src/auth.js";
import { dishes, restaurants, type Dish, type Restaurant } from "../src/catalogue.js";

export const mkUser = async (p: Profile) => (await userFromToken(await evalUser(p)))!;
/** First dish (with its restaurant) that matches; open restaurants only unless told otherwise. */
export function findDish(match: (d: Dish, r: Restaurant) => boolean, open = true): Dish {
  const d = [...dishes.values()].find((x) => { const r = restaurants.get(x.restaurant_id)!; return r.is_open === open && match(x, r); });
  if (!d) throw new Error("No dish in the dataset matches this test");
  return d;
}
