namespace Fixture.Codeunits;

// The only missing using here is reported as AL0118 (the name does not exist), not AL0185.
codeunit 50110 "Fx Subscriber"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Sales-Post", OnBeforePostSalesDoc, '', false, false)]
    local procedure OnBeforePostSalesDoc()
    begin
    end;
}
