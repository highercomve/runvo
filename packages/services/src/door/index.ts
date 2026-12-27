import { notBuilt } from "@runvo/core";
import type { Door, Make } from "../interfaces";

export const makeDoor: Make<Door> = () => notBuilt("Door");
