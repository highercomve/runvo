import { notBuilt } from "@runvo/core";
import type { Live, Make } from "../interfaces";

export const makeLive: Make<Live> = () => notBuilt("Live");
