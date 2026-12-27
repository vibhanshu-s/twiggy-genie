import restaurantsJson from "../data/restaurants.json" with { type: "json" };
import dishesJson from "../data/dishes.json" with { type: "json" };

/** Restaurants and dishes never change at runtime, so they live in memory. Only user data is in Postgres. */
export type Restaurant = {
  id: string; name: string; city: string; cuisine: string; description: string; lat: number; lng: number;
  rating: number; open_hours: string; is_open: boolean; price_band: number;
};
export type Dish = {
  id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
};

export const restaurants = new Map((restaurantsJson as Restaurant[]).map((r) => [r.id, r]));
export const dishes = new Map((dishesJson as Dish[]).map((d) => [d.id, d]));
export const menus = new Map<string, Dish[]>([...restaurants.keys()].map((id) => [id, []]));
for (const d of dishes.values()) menus.get(d.restaurant_id)!.push(d);
