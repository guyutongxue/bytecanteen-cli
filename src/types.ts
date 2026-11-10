import type { SerializedCookie } from "tough-cookie";

export type MealTime = "breakfast" | "lunch" | "dinner";

export interface MenuItem {
  additionalInfo: unknown;
  description: string | null;
  foodName: string;
  kindCode: string;
  kindName: string;
  sku: unknown;
  tags: unknown;
  typeName: string;
}

export interface MenuSite {
  boxMealItems: MenuItem[];
  selfServiceItems: MenuItem[];
  siteId: number;
  siteLabel: string;
}

export interface MenuData extends Record<string, unknown> {
  buildingCode: string;
  buildingName: string | null;
  cityCode: string;
  cityName: string;
  hidingReason: string | null;
  isShowTimeLabel: boolean;
  mealTimeCode: string;
  mealTimeName: string;
  menuEndTime: string;
  menuSites: MenuSite[] | null;
  menuStartTime: string;
}

export interface Building extends Record<string, unknown> {
  address: string;
  cityName: string;
  mdmCode: string;
  regionName: string;
}

export interface Credentials {
  larkSessionId?: string;
  larkCookies?: SerializedCookie[];
  smartcanteenExpiresAt?: string;
  smartcanteenSessionId?: string;
}

export interface CredentialStore {
  read(): Promise<Credentials>;
  write(credentials: Credentials): Promise<void>;
}
