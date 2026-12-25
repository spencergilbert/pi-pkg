import React from "react";
import { Button } from "./button";

export interface Props {
  label: string;
}

export const App = ({ label }: Props) => {
  return <Button>{label}</Button>;
};

export default function Page(props: Props) {
  return <div>{props.label}</div>;
}

export class Widget extends React.Component<Props> {
  render() {
    return <span />;
  }
}
