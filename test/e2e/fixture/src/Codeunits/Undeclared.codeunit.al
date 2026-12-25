namespace Fixture.Codeunits;

// Not a missing using: nobody declared the variable Customer. It is the same AL0118 message as for
// Database::Customer, but the AL server offers no using fix, and the extension must leave the file alone.
codeunit 50109 "Fx Undeclared"
{
    procedure Touch()
    begin
        Customer.FindFirst();
    end;
}
